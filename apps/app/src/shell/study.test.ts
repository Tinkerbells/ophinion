// New file (not derived from Paseo): shell model integration tests for chat-first study.

import { describe, expect, test, vi } from 'vitest';
import { LlmSettingsError } from '@ophinion/client/llm';
import type {
  ChatSessionSummary,
  ChatSessionsSnapshot,
  StudyAction,
  StudyResult,
  StudyStep,
} from '@ophinion/protocol/llm';
import type {
  ConceptInput,
  LearningConceptView,
  LearningPlanItem,
} from '@ophinion/protocol/learning/descriptor';
import type {
  ComposerAttachment,
  ModelSelection,
  ShellMessage,
  ShellSessionSummary,
} from '@ophinion/ui';
import {
  STUDY_SESSION_DELETE_BLOCKED_ERROR,
  type StudyLearningBackend,
} from '../llm/study-controller';
import { ShellModel } from './model.js';
import {
  type WorkspaceReply,
  type WorkspaceSession,
  type WorkspaceSource,
} from './workspace-source.js';

vi.mock('@ophinion/ui', async () => ({
  ...(await import('../../../../packages/ui/src/components/ui/shell/registry')),
  ...(await import('../../../../packages/ui/src/components/ui/shell/safe-reason')),
  ...(await import('../../../../packages/ui/src/components/ui/shell/composer-attachment-uri')),
  ...(await import('../../../../packages/ui/src/components/ui/shell/slash-commands')),
}));

const NOW = '2026-12-27T10:00:00.000Z';
const ATTACHMENT: ComposerAttachment = {
  id: 'att-1',
  name: 'notes.txt',
  uri: 'blob:notes',
  mimeType: 'text/plain',
  size: 12,
};

function summary(id: string, title = 'Scope'): ChatSessionSummary {
  return {
    id,
    title,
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
    revision: 1,
    revealed: false,
    ...overrides,
  };
}

function concept(overrides: Partial<LearningConceptView> = {}): LearningConceptView {
  return {
    id: 'concept-1',
    title: 'Scope',
    topic: 'javascript',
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

function planItem(overrides: Partial<LearningPlanItem> = {}): LearningPlanItem {
  return {
    position: 1,
    conceptId: 'concept-1',
    title: 'Scope',
    topic: 'javascript',
    reason: 'new',
    mastery: 'unseen',
    dueAt: null,
    unmetPrerequisites: [],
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
  refreshScript: (() => Promise<void>) | null = null;
  created: ConceptInput[] = [];
  createScript: ((concept: ConceptInput) => Promise<void>) | null = null;

  async refresh(): Promise<void> {
    this.refreshCount += 1;
    if (this.refreshScript !== null) await this.refreshScript();
  }

  async createConcept(conceptInput: ConceptInput): Promise<void> {
    this.created.push(conceptInput);
    if (this.createScript !== null) await this.createScript(conceptInput);
  }
}

interface Submission {
  readonly id: string;
  readonly text: string;
  readonly history?: readonly ShellMessage[];
}

class StudySource implements WorkspaceSource {
  historyIdentity: string | undefined = 'daemon:a';
  studyConnected = true;
  readonly studyActions: StudyAction[] = [];
  readonly activeLookups: { sessionId?: string }[] = [];
  readonly sent: Submission[] = [];
  readonly activeBySession = new Map<string, StudyStep>();
  readonly explicitTranscripts = new Map<string, WorkspaceSession>();
  studyScript: ((action: StudyAction) => Promise<StudyResult> | StudyResult) | null = null;
  activeScript: ((args: { sessionId?: string }) => Promise<StudyResult> | StudyResult) | null =
    null;
  deleteCalls = 0;
  transcriptMessages: ShellMessage[] = [];

  readonly listSessionPage?: WorkspaceSource['listSessionPage'];
  readonly subscribeSessions?: WorkspaceSource['subscribeSessions'];
  sessionsPage: ChatSessionsSnapshot = { sessions: [], hasOlder: false };
  olderTranscript: WorkspaceSession | null = null;
  private sessionsListener: ((state: ChatSessionsSnapshot) => void) | null = null;

  constructor(persistent = true) {
    if (persistent) {
      this.listSessionPage = () => Promise.resolve(this.sessionsPage);
      this.subscribeSessions = (listener) => {
        this.sessionsListener = (state) => listener(state);
        return () => {
          this.sessionsListener = null;
        };
      };
    }
  }

  publishSessions(page: ChatSessionsSnapshot): void {
    this.sessionsPage = page;
    this.sessionsListener?.(page);
  }

  loadOlderMessages(id: string): Promise<WorkspaceSession> {
    const older = this.olderTranscript;
    if (older !== null) return Promise.resolve({ ...older, id });
    return this.loadSession(id);
  }

  listSessions(): Promise<readonly ShellSessionSummary[]> {
    return Promise.resolve([]);
  }

  loadSession(id: string): Promise<WorkspaceSession> {
    const explicit = this.explicitTranscripts.get(id);
    if (explicit !== undefined) return Promise.resolve({ ...explicit, id });
    const active = this.activeBySession.get(id);
    return Promise.resolve({
      id,
      title: 'Scope',
      messages: [...this.transcriptMessages],
      ...(active !== undefined ? { activeStep: active } : {}),
      hasOlder: false,
    });
  }

  subscribeSession(): () => void {
    return () => undefined;
  }

  async deleteSession(): Promise<void> {
    this.deleteCalls += 1;
  }

  async sendMessage(
    id: string,
    text: string,
    _selection: ModelSelection,
    _signal: AbortSignal,
    _attachments?: readonly ComposerAttachment[],
    history?: readonly ShellMessage[],
  ): Promise<WorkspaceReply> {
    this.sent.push({ id, text, ...(history !== undefined ? { history } : {}) });
    return { text: 'Reply' };
  }

  async studyAction(action: StudyAction): Promise<StudyResult> {
    this.studyActions.push(action);
    const result = await (this.studyScript?.(action) ?? {});
    if (result.step !== undefined) {
      if (result.step.phase === 'completed' || result.step.phase === 'skipped') {
        this.activeBySession.delete(result.step.sessionId);
      } else {
        this.activeBySession.set(result.step.sessionId, result.step);
      }
    }
    return result;
  }

  async getActiveStudyStep(args: { sessionId?: string }): Promise<StudyResult> {
    this.activeLookups.push(args);
    return (await this.activeScript?.(args)) ?? {};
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

describe('ShellModel study wiring', () => {
  test('routes home /learn before model checks, saves the step and starts without a model', async () => {
    const source = new StudySource();
    const learning = new FakeLearning();
    const shell = new ShellModel(source);
    shell.setStudyLearning(learning);
    source.studyScript = (action) => {
      const active = step({ sessionId: action.sessionId });
      return { step: active, session: summary(action.sessionId) };
    };
    shell.setHomeDraft('/learn');

    await shell.send();

    expect(source.sent).toEqual([]);
    expect(source.studyActions).toHaveLength(1);
    expect(source.studyActions[0]).toMatchObject({
      kind: 'start',
      action: 'learn',
      sessionId: expect.any(String),
    });
    expect(source.studyActions[0]?.operationId).toEqual(expect.any(String));
    const id = shell.activeSessionId;
    expect(id).not.toBeNull();
    expect(shell.homeDraft).toBe('');
    const messages = shell.messagesFor(id ?? '');
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ role: 'study', text: 'Scope', step: { id: 'step-1' } });
    expect(shell.activeSessionMessages).toEqual(messages);
    expect(shell.isSavedSession(id ?? '')).toBe(true);
    expect(shell.activeSessionTitle).toBe('Scope');
    shell.dispose();
  });

  test('allows study commands through composer checks without any configured model', async () => {
    const source = new StudySource();
    const learning = new FakeLearning();
    const shell = new ShellModel(source);
    shell.setStudyLearning(learning);
    source.studyScript = (action) => {
      const active = step({ sessionId: action.sessionId, id: 'step-no-model' });
      return { step: active, session: summary(action.sessionId) };
    };
    shell.setHomeDraft('/learn');
    expect(shell.canSend).toBe(true);
    expect(shell.sendDisabledReason).toBeNull();
    await shell.send();
    const id = shell.activeSessionId;
    expect(id).not.toBeNull();
    shell.setDraft(id ?? '', '/review');
    expect(shell.canSend).toBe(true);
    expect(shell.sendDisabledReason).toBeNull();
    await shell.send();
    expect(source.studyActions.at(-1)).toMatchObject({ kind: 'start', action: 'review' });
    shell.setDraft(id ?? '', 'plain question');
    expect(shell.canSend).toBe(false);
    expect(shell.sendDisabledReason).toContain('No model');
    shell.dispose();
  });

  test('routes session slash study actions before model checks and keeps unknown slash text for chat', async () => {
    const source = new StudySource();
    const learning = new FakeLearning();
    const shell = new ShellModel(source);
    shell.setStudyLearning(learning);
    const id = shell.newSession();
    source.studyScript = (action) => {
      const active = step({ sessionId: action.sessionId, id: 'step-local' });
      return { step: active, session: summary(action.sessionId) };
    };
    shell.setDraft(id, '/next');
    await shell.send();
    expect(source.sent).toEqual([]);
    expect(source.studyActions[0]).toMatchObject({ kind: 'start', action: 'next', sessionId: id });
    expect(shell.draftFor(id)).toBe('');

    shell.setDraft(id, '/unknown thing');
    await shell.send();
    expect(source.sent).toEqual([]);
    expect(source.studyActions).toHaveLength(1);
    expect(shell.draftFor(id)).toBe('/unknown thing');
    shell.dispose();
  });

  test('opens placement picker from /placement without recording an attempt and starts with the chosen concept', async () => {
    const source = new StudySource();
    const learning = new FakeLearning();
    const shell = new ShellModel(source);
    shell.setStudyLearning(learning);
    source.studyScript = (action) => {
      const active = step({
        sessionId: action.sessionId,
        id: 'step-diagnostic',
        mode: 'diagnostic',
        reason: 'diagnostic',
        phase: 'awaiting_assessment',
      });
      return { step: active, session: summary(action.sessionId) };
    };
    shell.setHomeDraft('/placement');
    await shell.send();
    expect(shell.study.placementOpen).toBe(true);
    expect(shell.study.placementSessionId).toBeNull();
    expect(shell.homeDraft).toBe('');
    expect(source.studyActions).toEqual([]);

    const outcome = await shell.choosePlacementConcept('concept-1');
    expect(outcome.ok).toBe(true);
    expect(outcome.sessionId).not.toBeNull();
    expect(source.studyActions[0]).toMatchObject({
      kind: 'start',
      action: 'placement',
      conceptId: 'concept-1',
    });
    expect(shell.study.placementOpen).toBe(false);
    expect(shell.study.activeStepFor(outcome.sessionId ?? '')).toMatchObject({
      phase: 'awaiting_assessment',
      mode: 'diagnostic',
    });
    shell.dispose();
  });

  test('keeps Answer and Ask drafts separate and submits answers without touching the chat draft', async () => {
    const source = new StudySource();
    const learning = new FakeLearning();
    const shell = new ShellModel(source);
    shell.setStudyLearning(learning);
    const id = shell.newSession();
    const active = step({ sessionId: id, id: 'step-answer' });
    source.studyScript = (action) => {
      if (action.kind === 'start') return { step: active, session: summary(id) };
      if (action.kind === 'answer') {
        return {
          step: { ...active, phase: 'discussing', revision: 2, answer: action.answer },
          session: summary(id),
        };
      }
      return {};
    };
    await shell.startStudy('learn', { sessionId: id });
    expect(shell.composerIntentFor(id)).toBe('answer');
    expect(shell.answerIntentFor(id)).toMatchObject({
      required: true,
      canSubmit: true,
      stepId: 'step-answer',
    });

    shell.updateComposerDraft('My answer');
    expect(shell.study.answerDraftFor(id, 'step-answer')).toBe('My answer');
    expect(shell.draftFor(id)).toBe('');

    shell.setComposerIntent(id, 'ask');
    expect(shell.composerIntentFor(id)).toBe('ask');
    expect(shell.composerDraftFor(id)).toBe('');
    shell.updateComposerDraft('A chat question');
    expect(shell.draftFor(id)).toBe('A chat question');

    shell.setComposerIntent(id, 'answer');
    expect(shell.composerDraftFor(id)).toBe('My answer');
    await shell.sendStudyAnswer();
    expect(source.studyActions.at(-1)).toMatchObject({
      kind: 'answer',
      stepId: 'step-answer',
      revision: 1,
      answer: 'My answer',
    });
    expect(shell.study.answerDraftFor(id, 'step-answer')).toBe('');
    expect(shell.draftFor(id)).toBe('A chat question');
    expect(shell.study.activeStepFor(id)).toMatchObject({ phase: 'discussing', revision: 2 });
    shell.dispose();
  });

  test('rejects blank recall answers, preserves drafts on refusal and keeps late answer edits', async () => {
    const source = new StudySource();
    const learning = new FakeLearning();
    const shell = new ShellModel(source);
    shell.setStudyLearning(learning);
    const id = shell.newSession();
    const active = step({ sessionId: id, id: 'step-answer' });
    source.studyScript = (action) => {
      if (action.kind === 'start') return { step: active, session: summary(id) };
      return {};
    };
    await shell.startStudy('learn', { sessionId: id });
    await shell.sendStudyAnswer();
    expect(source.studyActions).toHaveLength(1);

    shell.updateComposerDraft('first');
    const pending = deferred<StudyResult>();
    source.studyScript = () => pending.promise;
    const sending = shell.sendStudyAnswer();
    expect(shell.sendingAnswerFor(id)).toBe(true);
    shell.updateComposerDraft('edited while sending');
    pending.resolve({});
    await sending;
    expect(shell.study.answerDraftFor(id, 'step-answer')).toBe('edited while sending');
    expect(shell.study.stateFor(id).error).toBeNull();

    source.studyScript = () => {
      throw new LlmSettingsError({
        code: 'invalid_request',
        message: 'raw refusal text',
        retryable: false,
      });
    };
    await shell.sendStudyAnswer();
    expect(shell.study.answerDraftFor(id, 'step-answer')).toBe('edited while sending');
    expect(shell.study.activeStepFor(id)).toMatchObject({ id: 'step-answer' });
    expect(shell.study.stateFor(id).error).toMatchObject({ title: 'Change refused' });
    expect(shell.study.stateFor(id).error?.message).not.toContain('raw refusal');
    shell.dispose();
  });

  test('moves home draft and attachments into a new study session but preserves them when resuming', async () => {
    const source = new StudySource();
    const learning = new FakeLearning();
    const shell = new ShellModel(source);
    shell.setStudyLearning(learning);
    source.studyScript = (action) => {
      const active = step({ sessionId: action.sessionId, id: 'step-home' });
      return { step: active, session: summary(action.sessionId) };
    };
    shell.setHomeDraft('Ask this later');
    shell.setHomeAttachments([ATTACHMENT]);
    const first = await shell.startStudyFromHome('next');
    expect(first.ok).toBe(true);
    const id = first.sessionId ?? '';
    expect(id).not.toBe('');
    expect(shell.draftFor(id)).toBe('Ask this later');
    expect(shell.attachmentsFor(id)).toEqual([ATTACHMENT]);
    expect(shell.homeDraft).toBe('');
    expect(shell.homeAttachments).toEqual([]);

    shell.setDraft(id, 'Session draft');
    shell.setHomeDraft('Home question kept');
    shell.setHomeAttachments([ATTACHMENT]);
    const resumed = await shell.startStudyFromHome('learn');
    expect(resumed.sessionId).toBe(id);
    expect(shell.draftFor(id)).toBe('Session draft');
    expect(shell.attachmentsFor(id)).toEqual([ATTACHMENT]);
    expect(shell.homeDraft).toBe('Home question kept');
    expect(shell.homeAttachments).toEqual([ATTACHMENT]);
    expect(source.studyActions).toHaveLength(2);
    shell.dispose();
  });

  test('ignores late study results after an identity change and clears pending on transient loss but drafts on explicit disconnect', async () => {
    const source = new StudySource();
    const learning = new FakeLearning();
    const shell = new ShellModel(source);
    shell.setStudyLearning(learning);
    const id = shell.newSession();
    shell.setDraft(id, 'window draft');
    const first = deferred<StudyResult>();
    source.studyScript = () => first.promise;
    shell.syncStudyConnection('daemon:a', true);
    const pendingStart = shell.startStudy('learn', { sessionId: id });
    await flush();
    expect(shell.study.stateFor(id).pending).toBe('start');
    const active = step({ sessionId: id, id: 'step-late' });
    source.historyIdentity = 'daemon:b';
    shell.syncStudyConnection('daemon:b', true);
    first.resolve({ step: active, session: summary(id) });
    await expect(pendingStart).resolves.toBeNull();
    expect(shell.study.activeStepFor(id)).toBeNull();
    expect(shell.draftFor(id)).toBe('window draft');

    source.historyIdentity = 'daemon:b';
    const second = deferred<StudyResult>();
    source.studyScript = () => second.promise;
    const answerStep = step({ sessionId: id, id: 'step-answer' });
    source.studyScript = (action) =>
      action.kind === 'start' ? { step: answerStep, session: summary(id) } : second.promise;
    await shell.startStudy('learn', { sessionId: id });
    shell.updateComposerDraft('answer draft');
    const sending = shell.sendStudyAnswer();
    await flush();
    shell.syncStudyConnection('daemon:b', false);
    expect(shell.study.stateFor(id).pending).toBeNull();
    learning.status = 'reconnecting';
    expect(shell.answerIntentFor(id)?.canSubmit).toBe(false);
    await shell.sendStudyAnswer();
    expect(source.studyActions.filter((action) => action.kind === 'answer')).toHaveLength(1);
    source.historyIdentity = 'daemon:b';
    second.resolve({});
    await sending;
    expect(shell.draftFor(id)).toBe('window draft');
    expect(shell.study.answerDraftFor(id, 'step-answer')).toBe('answer draft');

    shell.syncStudyConnection(undefined, false);
    expect(shell.draftFor(id)).toBe('');
    expect(shell.study.answerDraftFor(id, 'step-answer')).toBe('');
    expect(shell.homeDraft).toBe('');
    expect(shell.activeSessionId).toBeNull();
    shell.dispose();
  });

  test('prepends an out-of-page active step before the loaded page and keeps order when the card pages in', async () => {
    const source = new StudySource();
    const learning = new FakeLearning();
    const shell = new ShellModel(source);
    shell.setStudyLearning(learning);
    const id = shell.newSession();
    const active = step({ sessionId: id, id: 'step-early' });
    const tail: ShellMessage = { id: 'msg-tail', role: 'learner', text: 'Newer message' };
    source.explicitTranscripts.set(id, {
      id,
      title: 'Scope',
      messages: [tail],
      activeStep: active,
      hasOlder: true,
    });
    await shell.loadSession(id);
    const before = shell.messagesFor(id);
    expect(before.map((message) => message.id)).toEqual(['step-early', 'msg-tail']);
    expect(before[0]?.role).toBe('study');

    source.olderTranscript = {
      id,
      title: 'Scope',
      messages: [{ id: 'msg-study', role: 'study', text: 'Scope', step: active }, tail],
      activeStep: active,
      hasOlder: false,
    };
    await shell.loadOlderMessages(id);
    const after = shell.messagesFor(id);
    expect(after.map((message) => message.id)).toEqual(['msg-study', 'msg-tail']);
    expect(after[0]?.role).toBe('study');
    shell.dispose();
  });

  test('refreshes the global active step when session summaries change activeStepId', async () => {
    const source = new StudySource();
    const learning = new FakeLearning();
    const shell = new ShellModel(source);
    shell.setStudyLearning(learning);
    const base = summary('session-list');
    source.sessionsPage = { sessions: [base], hasOlder: false };
    await shell.loadSessions();
    const active = step({ sessionId: base.id, id: 'step-list' });
    source.activeScript = () => ({
      step: active,
      session: { ...base, activeStepId: active.id },
    });
    source.publishSessions({
      sessions: [{ ...base, activeStepId: active.id }],
      hasOlder: false,
    });
    await flush();
    expect(shell.study.globalActiveStep?.id).toBe('step-list');
    expect(shell.study.globalActiveSession?.id).toBe(base.id);

    source.activeScript = () => ({});
    source.publishSessions({ sessions: [base], hasOlder: false });
    await flush();
    expect(shell.study.globalActiveStep).toBeNull();
    shell.dispose();
  });

  test('preserves the home draft on initial auth failure and transient connection loss', () => {
    const source = new StudySource();
    const shell = new ShellModel(source);
    shell.setHomeDraft('Keep this question');
    shell.setHomeAttachments([ATTACHMENT]);
    shell.syncStudyConnection(undefined, false);
    expect(shell.homeDraft).toBe('Keep this question');
    expect(shell.homeAttachments).toEqual([ATTACHMENT]);
    shell.syncStudyConnection('daemon:a', false);
    expect(shell.homeDraft).toBe('Keep this question');
    shell.syncStudyConnection('daemon:a', true);
    shell.syncStudyConnection('daemon:a', false);
    expect(shell.homeDraft).toBe('Keep this question');
    shell.syncStudyConnection(undefined, false);
    expect(shell.homeDraft).toBe('');
    expect(shell.homeAttachments).toEqual([]);
    shell.dispose();
  });

  test('shows completed card updates in place and blocks deletion while confirmation is unresolved', async () => {
    const source = new StudySource();
    const learning = new FakeLearning();
    const shell = new ShellModel(source);
    shell.setStudyLearning(learning);
    const id = shell.newSession();
    const initial = step({
      sessionId: id,
      id: 'step-confirm',
      phase: 'discussing',
      revision: 2,
      answer: 'My answer',
    });
    source.studyScript = (action) => {
      if (action.kind === 'start') return { step: initial, session: summary(id) };
      return {};
    };
    await shell.startStudy('learn', { sessionId: id });
    source.transcriptMessages = [{ id: 'msg-study', role: 'study', text: 'Scope', step: initial }];
    await shell.loadSession(id);
    expect(shell.messagesFor(id)[0]).toMatchObject({
      id: 'msg-study',
      role: 'study',
      step: { phase: 'discussing' },
    });

    const pending = deferred<StudyResult>();
    source.studyScript = () => pending.promise;
    const confirm = shell.study.confirm(id, 'step-confirm', 'correct');
    await flush();
    expect(shell.study.stateFor(id).pending).toBe('confirm');
    await expect(shell.deleteSession(id)).resolves.toBe(false);
    expect(shell.deleteError).toBe(STUDY_SESSION_DELETE_BLOCKED_ERROR);
    expect(source.deleteCalls).toBe(0);

    const completed = step({
      sessionId: id,
      id: 'step-confirm',
      phase: 'completed',
      revision: 3,
      answer: 'My answer',
      outcome: 'correct',
      syncId: 5,
    });
    pending.resolve({ step: completed, session: summary(id) });
    await expect(confirm).resolves.toMatchObject({ step: { phase: 'completed' } });
    expect(shell.study.activeStepFor(id)).toBeNull();
    expect(shell.messagesFor(id)[0]).toMatchObject({
      id: 'msg-study',
      role: 'study',
      step: { phase: 'completed', outcome: 'correct', syncId: 5 },
    });
    shell.dispose();
  });

  test('returns the stored message array without allocation when there are no study entries', async () => {
    const source = new StudySource();
    const shell = new ShellModel(source);
    const id = shell.newSession();
    source.explicitTranscripts.set(id, {
      id,
      title: 'Chat',
      messages: [
        { id: 'l-1', role: 'learner', text: 'Hello' },
        { id: 'a-1', role: 'assistant', text: 'Hi' },
      ],
      hasOlder: false,
    });
    await shell.loadSession(id);
    const first = shell.messagesFor(id);
    expect(shell.messagesFor(id)).toBe(first);
    expect(first).toHaveLength(2);
    shell.dispose();
  });

  test('excludes study entries from provider chat history', async () => {
    const source = new StudySource(false);
    const shell = new ShellModel(source);
    shell.updateModelCatalog([{ id: 'model-a', label: 'Model A', status: 'ready' }]);
    const id = shell.newSession();
    const active = step({ sessionId: id, id: 'step-hidden' });
    source.explicitTranscripts.set(id, {
      id,
      title: 'Scope',
      messages: [
        { id: 'learner-1', role: 'learner', text: 'Earlier question' },
        { id: 'study-msg', role: 'study', text: 'Scope', step: active },
        { id: 'assistant-1', role: 'assistant', text: 'Earlier answer' },
      ],
      activeStep: active,
      hasOlder: false,
    });
    await shell.loadSession(id);
    shell.setDraft(id, 'New question');
    await shell.send();
    expect(source.sent[0]?.history).toEqual([
      { id: 'learner-1', role: 'learner', text: 'Earlier question' },
      { id: 'assistant-1', role: 'assistant', text: 'Earlier answer' },
    ]);
    shell.dispose();
  });

  test('supports direct legacy entry for placement and continues after a completed step only when refresh settles', async () => {
    const source = new StudySource();
    const learning = new FakeLearning();
    learning.plan = [planItem()];
    learning.graph = [concept()];
    const shell = new ShellModel(source);
    shell.setStudyLearning(learning);
    const placement = await shell.handleLegacyStudyEntry('placement');
    expect(placement.ok).toBe(true);
    expect(shell.study.placementOpen).toBe(true);
    expect(shell.study.placementSessionId).toBeNull();
    shell.study.closePlacement();

    const id = shell.newSession();
    const completed = step({
      sessionId: id,
      id: 'step-done',
      phase: 'completed',
      revision: 3,
      answer: 'answer',
      outcome: 'correct',
      syncId: 2,
    });
    source.transcriptMessages = [
      { id: 'msg-study', role: 'study', text: 'Scope', step: completed },
    ];
    source.studyScript = (action) => {
      const active = step({ sessionId: action.sessionId, id: 'step-next', revision: 1 });
      return { step: active, session: summary(action.sessionId) };
    };
    await shell.loadSession(id);
    const refresh = deferred<void>();
    learning.refreshScript = () => refresh.promise;
    const refreshing = shell.study.refreshLearning();
    await expect(shell.continueStudyAfter(id)).resolves.toBeNull();
    refresh.resolve();
    await refreshing;

    const continued = await shell.continueStudyAfter(id);
    expect(continued).toMatchObject({ step: { id: 'step-next' } });
    expect(source.studyActions.at(-1)).toMatchObject({
      kind: 'start',
      action: 'next',
      sessionId: id,
    });
    shell.dispose();
  });
});
