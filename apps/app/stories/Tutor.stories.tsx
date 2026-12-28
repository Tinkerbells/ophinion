// New file (not derived from Paseo): StoryLite previews of tutor presentation, assessment,
// program review, consent and composer controls without providers or model calls.

import { useState } from 'react';
import type { StoryLiteMeta, StoryLiteStoryDefinition } from '@storylite/storylite';
import {
  Alert,
  Button,
  Inline,
  SessionWorkspace,
  Stack,
  Text,
  TutorAccessControl,
  TutorAssessmentCard,
  TutorPresentCard,
  TutorProgramCard,
  type ShellMessage,
  type StudyOutcome,
  type StudyStep,
  type TutorEffect,
  type TutorProgramRecord,
  type TutorProgramReview,
  type TutorWorkspaceActions,
} from '@ophinion/ui';
import { StoryPreview } from './StoryPreview';

const PRESENT_EFFECTS: readonly TutorEffect[] = [
  {
    kind: 'present',
    stepId: 'step-1',
    revision: 1,
    mode: 'explain',
    text: 'A closure is a function together with the lexical environment where it was created.',
    example:
      'function counter() { let n = 0; return () => ++n; } const next = counter(); next(); next();',
    assisted: false,
  },
  {
    kind: 'present',
    stepId: 'step-1',
    revision: 1,
    mode: 'question',
    text: 'Which binding does next read when it increments n?',
    example: 'const next = counter(); next(); // 1, then 2',
    question: 'Why does n survive after counter returns?',
    assisted: true,
  },
  {
    kind: 'present',
    stepId: 'step-1',
    revision: 1,
    mode: 'hint',
    text: 'Look at the place where the function is defined, not where it is called.',
    assisted: true,
  },
  {
    kind: 'present',
    stepId: 'step-1',
    revision: 1,
    mode: 'example',
    text: 'Two handlers share a counter through a factory.',
    example: 'const makeId = () => { let id = 0; return () => ++id; };',
    assisted: false,
  },
  {
    kind: 'present',
    stepId: 'step-1',
    revision: 1,
    mode: 'interview',
    text: 'Interview practice',
    question: 'Where would you use a closure to encapsulate private state?',
    assisted: false,
  },
];

const ASSESSMENT_EFFECT: Extract<TutorEffect, { readonly kind: 'assessment' }> = {
  kind: 'assessment',
  stepId: 'step-1',
  revision: 1,
  outcome: 'partial',
  rationale:
    'You identified the captured environment, but did not explain that captured bindings stay reachable after the outer function returns.',
  misconception: 'Believing a closure copies values instead of keeping live bindings.',
  assisted: true,
};

const PROGRAM_DOCUMENT = {
  schemaVersion: 1,
  program: 'JavaScript interview foundations',
  concepts: [
    {
      id: 'event-loop',
      title: 'Event loop',
      topic: 'Async',
      description: 'Tasks, microtasks and render steps.',
      prerequisites: [],
    },
    {
      id: 'microtasks',
      title: 'Microtasks',
      topic: 'Async',
      description: 'Promise callbacks run before the next macrotask.',
      prerequisites: ['event-loop'],
    },
    {
      id: 'promises',
      title: 'Promises',
      topic: 'Async',
      prerequisites: ['event-loop', 'microtasks'],
    },
    {
      id: 'async-await',
      title: 'Async and await',
      topic: 'Async',
      prerequisites: ['promises'],
    },
    {
      id: 'http-caching',
      title: 'HTTP caching',
      topic: 'Networking',
      prerequisites: [],
    },
  ],
};

const PROGRAM_DIFF = {
  concepts: [
    { id: 'event-loop', status: 'unchanged' as const, prerequisites: { added: [], removed: [] } },
    {
      id: 'microtasks',
      status: 'updated' as const,
      prerequisites: { added: ['event-loop'], removed: [] },
    },
    {
      id: 'promises',
      status: 'created' as const,
      prerequisites: { added: ['event-loop', 'microtasks'], removed: [] },
    },
    {
      id: 'async-await',
      status: 'created' as const,
      prerequisites: { added: ['promises'], removed: [] },
    },
    {
      id: 'http-caching',
      status: 'created' as const,
      prerequisites: { added: [], removed: [] },
    },
  ],
  created: ['promises', 'async-await', 'http-caching'],
  updated: ['microtasks'],
  unchanged: ['event-loop'],
  prerequisitesChanged: ['microtasks', 'promises', 'async-await'],
  summary: { created: 3, updated: 1, unchanged: 1, prerequisitesChanged: 3 },
};

const READY_RECORD: TutorProgramRecord = {
  id: 'generation-1',
  status: 'ready',
  attempts: 1,
  maxAttempts: 2,
  instruction: 'Emphasize async debugging and add more interview practice.',
  document: PROGRAM_DOCUMENT,
  diff: PROGRAM_DIFF,
};

function programState(
  status: TutorProgramReview['program']['status'],
  overrides: {
    readonly messageId?: string;
    readonly record?: Partial<TutorProgramRecord>;
    readonly reviewToken?: string;
  } = {},
): TutorProgramReview {
  const baseRecord: TutorProgramRecord = {
    id: 'generation-1',
    status,
    attempts: status === 'queued' ? 0 : 1,
    maxAttempts: 2,
    ...overrides.record,
  };
  return {
    program: {
      sessionId: 'tutor-session',
      messageId: overrides.messageId ?? 'offer-1',
      generationId: 'generation-1',
      status,
      updatedAt: '2026-12-27T12:00:00.000Z',
    },
    record: baseRecord,
    reviewToken: overrides.reviewToken,
  };
}

function PresentDemo() {
  return (
    <StoryPreview>
      <Stack gap={4}>
        {PRESENT_EFFECTS.map((effect) =>
          effect.kind === 'present' ? <TutorPresentCard key={effect.mode} effect={effect} /> : null,
        )}
      </Stack>
    </StoryPreview>
  );
}

function AssessmentDemo() {
  const [activeStep, setActiveStep] = useState<{ id: string; revision: number } | null>({
    id: 'step-1',
    revision: 1,
  });
  const [result, setResult] = useState('No outcome confirmed yet.');
  return (
    <StoryPreview>
      <Stack gap={4}>
        <TutorAssessmentCard
          messageId="assessment-1"
          effect={ASSESSMENT_EFFECT}
          activeStep={activeStep}
          onConfirm={(input) => {
            setResult(`Confirmed ${input.outcome} for revision ${input.revision}.`);
            setActiveStep(null);
          }}
          onDismiss={() => setResult('Suggestion dismissed; no evidence recorded.')}
        />
        <Alert title="Preview action" message={result} />
        <Inline gap={2}>
          <Button
            variant="outline"
            size="sm"
            onPress={() => setActiveStep({ id: 'step-1', revision: 1 })}
          >
            Restore active revision
          </Button>
          <Button
            variant="outline"
            size="sm"
            onPress={() => setActiveStep({ id: 'step-1', revision: 2 })}
          >
            Show outdated suggestion
          </Button>
        </Inline>
      </Stack>
    </StoryPreview>
  );
}

function ProgramOfferDemo() {
  const [state, setState] = useState<TutorProgramReview | null>(null);
  const [log, setLog] = useState('No action yet.');
  return (
    <StoryPreview>
      <Stack gap={4}>
        <TutorProgramCard
          messageId="offer-1"
          goal="I have two weeks to prepare for a JavaScript interview and I struggle with asynchronous code."
          state={state}
          onGenerate={(messageId) => {
            setLog(`Generate requested for ${messageId}`);
            setState(
              programState('ready', { record: READY_RECORD, reviewToken: 'review-token-1' }),
            );
          }}
          onDismiss={() => setLog('Offer dismissed.')}
        />
        <Alert title="Preview action" message={log} />
      </Stack>
    </StoryPreview>
  );
}

function ProgramReviewDemo() {
  const [state, setState] = useState<TutorProgramReview>(
    programState('ready', { record: READY_RECORD, reviewToken: 'review-token-1' }),
  );
  const [log, setLog] = useState('No action yet.');
  return (
    <StoryPreview>
      <Stack gap={4}>
        <TutorProgramCard
          messageId="offer-1"
          goal="JavaScript interview foundations"
          state={state}
          onApply={(input) => {
            setLog(`Apply requested with token ${input.reviewToken}.`);
            setState(programState('applied', { record: { ...READY_RECORD, status: 'applied' } }));
          }}
          onRevise={(input) => {
            setLog(`Revision requested: ${input.instruction}`);
            setState(
              programState('ready', {
                record: {
                  ...READY_RECORD,
                  instruction: input.instruction,
                  updatedAt: '2026-12-27T12:05:00.000Z',
                },
                reviewToken: 'review-token-2',
              }),
            );
          }}
          onReject={(input) => {
            setLog(`Rejected ${input.generationId}.`);
            setState(programState('rejected', { record: { ...READY_RECORD, status: 'rejected' } }));
          }}
          onRetry={(input) => {
            setLog(`Retry requested for ${input.generationId} from ${input.messageId}.`);
            setState(programState('running', { record: { attempts: 1, maxAttempts: 2 } }));
          }}
          onDismiss={() => setLog('Program card dismissed.')}
          onStartLearning={() => setLog('Start learning requested.')}
          onCheckLevel={() => setLog('Check my level requested.')}
          onOpenGraph={() => setLog('Open graph requested.')}
        />
        <Alert title="Preview action" message={log} />
        <Inline gap={2}>
          <Button
            variant="outline"
            size="sm"
            onPress={() =>
              setState(
                programState('ready', { record: READY_RECORD, reviewToken: 'review-token-1' }),
              )
            }
          >
            Show ready review
          </Button>
        </Inline>
      </Stack>
    </StoryPreview>
  );
}

function ProgramReviewNoTokenDemo() {
  const [log, setLog] = useState('No action yet.');
  return (
    <StoryPreview>
      <Stack gap={4}>
        <TutorProgramCard
          messageId="offer-1"
          goal="JavaScript interview foundations"
          state={programState('ready', { record: READY_RECORD })}
          onApply={() => setLog('Apply should stay disabled without a review token.')}
          onRevise={(input) => setLog(`Revision requested: ${input.instruction}`)}
          onReject={() => setLog('Reject requested.')}
        />
        <Alert title="Preview action" message={log} />
      </Stack>
    </StoryPreview>
  );
}

function ProgramStatesDemo() {
  const [log, setLog] = useState('No action yet.');
  const queued = programState('queued');
  const running = programState('running', { record: { attempts: 1, maxAttempts: 2 } });
  const failed = programState('failed', {
    record: {
      attempts: 2,
      maxAttempts: 2,
      error: {
        code: 'program.invalid_document',
        message: 'The model returned a program with an unresolved prerequisite.',
        retryable: true,
      },
      diagnostics: [
        {
          code: 'program.unresolved_prerequisite',
          message: 'Concept promises references missing prerequisite event-loop.',
          path: 'concepts[2].prerequisites[0]',
        },
      ],
    },
  });
  const cancelled = programState('cancelled');
  const rejected = programState('rejected', { reviewToken: undefined });
  const applied = programState('applied', {
    record: { ...READY_RECORD, status: 'applied' },
  });
  return (
    <StoryPreview>
      <Stack gap={4}>
        <TutorProgramCard
          messageId="offer-queued"
          goal="JavaScript interview foundations"
          state={queued}
          onCancel={(input) => setLog(`Cancel ${input.generationId} from ${input.messageId}`)}
        />
        <TutorProgramCard
          messageId="offer-running"
          goal="JavaScript interview foundations"
          state={running}
          onCancel={(input) => setLog(`Cancel ${input.generationId} from ${input.messageId}`)}
        />
        <TutorProgramCard
          messageId="offer-failed"
          goal="JavaScript interview foundations"
          state={failed}
          onRetry={(input) => setLog(`Retry ${input.generationId} from ${input.messageId}`)}
          onDismiss={() => setLog('Failed card dismissed.')}
        />
        <TutorProgramCard
          messageId="offer-cancelled"
          goal="JavaScript interview foundations"
          state={cancelled}
          onRetry={(input) => setLog(`Retry ${input.generationId} from ${input.messageId}`)}
          onDismiss={() => setLog('Cancelled card dismissed.')}
        />
        <TutorProgramCard
          messageId="offer-rejected"
          goal="JavaScript interview foundations"
          state={rejected}
          onRetry={(input) => setLog(`Retry ${input.generationId} from ${input.messageId}`)}
          onDismiss={() => setLog('Rejected card dismissed.')}
        />
        <TutorProgramCard
          messageId="offer-applied"
          goal="JavaScript interview foundations"
          state={applied}
          onStartLearning={() => setLog('Start learning requested.')}
          onCheckLevel={() => setLog('Check my level requested.')}
          onOpenGraph={() => setLog('Open graph requested.')}
        />
        <Alert title="Preview action" message={log} />
      </Stack>
    </StoryPreview>
  );
}

function manyConceptTopic(number: number): string {
  if (number <= 60) return 'Foundations';
  if (number <= 100) return 'Async';
  return 'Interview';
}

const MANY_CONCEPTS = Array.from({ length: 120 }, (_, index) => {
  const number = index + 1;
  return {
    id: `concept-${number}`,
    title: `Concept ${number}`,
    topic: manyConceptTopic(number),
    description: `Practice item ${number}.`,
    prerequisites: number === 1 ? [] : [`concept-${number - 1}`],
  };
});

const MANY_DOCUMENT = {
  schemaVersion: 1,
  program: 'Large program review',
  concepts: MANY_CONCEPTS,
};

const MANY_DIFF = {
  concepts: MANY_CONCEPTS.map((concept) => ({
    id: concept.id,
    status: 'created' as const,
    prerequisites: { added: [...concept.prerequisites], removed: [] },
  })),
  created: MANY_CONCEPTS.map((concept) => concept.id),
  updated: [],
  unchanged: [],
  prerequisitesChanged: MANY_CONCEPTS.map((concept) => concept.id),
  summary: { created: 120, updated: 0, unchanged: 0, prerequisitesChanged: 120 },
};

function ProgramReviewManyConceptsDemo() {
  const [log, setLog] = useState('No action yet.');
  const state = programState('ready', {
    record: {
      ...READY_RECORD,
      document: MANY_DOCUMENT,
      diff: MANY_DIFF,
      instruction: 'Review every concept before applying.',
    },
    reviewToken: 'review-token-many',
  });
  return (
    <StoryPreview>
      <Stack gap={4}>
        <TutorProgramCard
          messageId="offer-1"
          goal="Large program review"
          state={state}
          onApply={(input) => setLog(`Applied with ${input.reviewToken}.`)}
          onRevise={(input) => setLog(`Revision: ${input.instruction}`)}
          onReject={(input) => setLog(`Rejected ${input.generationId}.`)}
          onRetry={(input) => setLog(`Retry ${input.generationId}.`)}
          onDismiss={() => setLog('Dismissed.')}
        />
        <Alert title="Preview action" message={log} />
      </Stack>
    </StoryPreview>
  );
}

const APPLIED_OVERLAY = programState('applied', {
  messageId: 'offer-applied',
  record: { ...READY_RECORD, status: 'applied' },
});

function ProgramMultipleOffersDemo() {
  const [draft, setDraft] = useState('');
  const [log, setLog] = useState('No action yet.');
  const messages: readonly ShellMessage[] = [
    {
      id: 'offer-old',
      role: 'assistant',
      text: 'This older offer never became a program.',
      tutor: { kind: 'program', goal: 'Stale unbound goal' },
    },
    {
      id: 'offer-applied',
      role: 'assistant',
      text: 'The first program is already applied.',
      tutor: { kind: 'program', goal: 'Applied goal' },
      tutorProgram: APPLIED_OVERLAY,
    },
    {
      id: 'offer-latest',
      role: 'assistant',
      text: 'I can draft another program from this goal.',
      tutor: { kind: 'program', goal: 'New goal' },
    },
  ];
  const tutor: TutorWorkspaceActions = {
    busyMessageId: null,
    disabledReason: null,
    onGenerateProgram: (messageId) => setLog(`Generate ${messageId}`),
    onRetryProgram: (input) => setLog(`Retry ${input.generationId} from ${input.messageId}`),
    onDismissEffect: (messageId) => setLog(`Dismissed ${messageId}`),
    onStartLearning: () => setLog('Start learning requested.'),
    onCheckLevel: () => setLog('Check my level requested.'),
    onOpenGraph: () => setLog('Open graph requested.'),
  };
  return (
    <StoryPreview fullscreen>
      <SessionWorkspace
        title="Multiple program offers"
        messages={messages}
        sidebarOpen={false}
        onToggleSidebar={() => undefined}
        draft={draft}
        onDraftChange={setDraft}
        onSend={() => setLog('Send requested.')}
        onStop={() => undefined}
        busy={false}
        canSend
        tutor={tutor}
        studyNotice={<Alert title="Preview action" message={log} />}
      />
    </StoryPreview>
  );
}

function ConsentDemo({ available = true }: { readonly available?: boolean }) {
  const [enabled, setEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  return (
    <StoryPreview>
      <Stack gap={4}>
        <TutorAccessControl
          access={{
            enabled,
            available,
            ...(available ? {} : { reason: 'This provider cannot enforce a tutor-only tool set.' }),
          }}
          modelLabel="GPT-4o"
          busy={busy}
          onChange={(next) => {
            setBusy(true);
            setEnabled(next);
            setTimeout(() => setBusy(false), 250);
          }}
          onRetry={() => setBusy(false)}
          testID="tutor-access-gpt-4o"
        />
        <Text variant="caption" muted>
          {enabled && available ? 'Access granted locally.' : 'Access not granted.'}
        </Text>
      </Stack>
    </StoryPreview>
  );
}

function ConsentErrorDemo() {
  const [message, setMessage] = useState('Could not read tutor access.');
  return (
    <StoryPreview>
      <Stack gap={4}>
        <TutorAccessControl
          access={null}
          modelLabel="GPT-4o"
          error={message}
          onChange={() => undefined}
          onRetry={() => setMessage('Retry requested; access still unavailable.')}
          testID="tutor-access-gpt-4o"
        />
      </Stack>
    </StoryPreview>
  );
}

function ComposerStateDemo({
  access,
  loading = false,
  error,
}: {
  readonly access: { enabled: boolean; available: boolean; reason?: string } | null;
  readonly loading?: boolean;
  readonly error?: string | null;
}) {
  const [draft, setDraft] = useState('Keep this draft intact');
  const [lastAction, setLastAction] = useState('No tutor action yet.');
  const messages: readonly ShellMessage[] = [
    {
      id: 'welcome',
      role: 'assistant',
      text: 'Welcome back. One composer takes questions and answers without switching modes.',
    },
  ];
  return (
    <StoryPreview fullscreen>
      <SessionWorkspace
        title="Tutor composer"
        messages={messages}
        sidebarOpen={false}
        onToggleSidebar={() => undefined}
        draft={draft}
        onDraftChange={setDraft}
        onSend={() => setLastAction('Send requested; draft kept in preview.')}
        onStop={() => setLastAction('Stop requested.')}
        busy={false}
        canSend
        composerTutor={{
          access,
          loading,
          error,
          onConfigure: () => setLastAction('Open tutor settings.'),
          onRetry: () => setLastAction('Retry tutor access.'),
        }}
        studyActions={
          <Button
            variant="outline"
            size="sm"
            onPress={() => setLastAction('Study actions requested.')}
          >
            Study actions
          </Button>
        }
        studyNotice={<Alert title="Preview action" message={lastAction} />}
      />
    </StoryPreview>
  );
}

const TUTOR_STEP: StudyStep = {
  id: 'step-1',
  sessionId: 'tutor-session',
  conceptId: 'closures',
  conceptVersion: 'v1',
  title: 'Closure scope',
  topic: 'JavaScript',
  prompt: 'Explain what a closure captures and why the captured value stays available.',
  mode: 'recall',
  reason: 'review',
  phase: 'awaiting_assessment',
  revision: 1,
  answer: 'A closure keeps the lexical scope where the function was defined.',
  revealed: false,
};

function ComposerFailureDemo() {
  const [draft, setDraft] = useState('A closure keeps the lexical scope where it was defined.');
  const [failure, setFailure] = useState<string | null>(
    'The provider rejected the tutor request. Retry when the provider recovers; the answer and draft remain local.',
  );
  const [log, setLog] = useState('No retry yet.');
  return (
    <StoryPreview fullscreen>
      <SessionWorkspace
        title="Tutor failure"
        messages={[
          {
            id: 'welcome',
            role: 'assistant',
            text: 'Explain what a closure captures before the tutor suggestion arrives.',
          },
        ]}
        sidebarOpen={false}
        onToggleSidebar={() => undefined}
        draft={draft}
        onDraftChange={setDraft}
        onSend={() => setLog('Answer submitted for feedback.')}
        onStop={() => undefined}
        busy={false}
        canSend
        reviewModelId="tutor-model"
        onSubmitManually={() => setLog('Answer submitted manually without tutor feedback.')}
        failureMessage={failure}
        retryTarget="previous"
        retryDisabledReason={null}
        onRetrySend={() => {
          setFailure(null);
          setLog('Retried tutor request with the same draft.');
        }}
        composerTutor={{
          access: { enabled: true, available: true },
          onConfigure: () => setLog('Open tutor settings.'),
        }}
        studyNotice={<Alert title="Preview action" message={log} />}
      />
    </StoryPreview>
  );
}

function WorkspaceTutorDemo() {
  const [step, setStep] = useState<StudyStep>(TUTOR_STEP);
  const [program, setProgram] = useState<TutorProgramReview | null>(null);
  const [draft, setDraft] = useState('Keep this draft intact');
  const [lastAction, setLastAction] = useState('Choose a tutor action or confirm an outcome.');
  const stepActive = step.phase !== 'completed' && step.phase !== 'skipped';
  const messages: readonly ShellMessage[] = [
    { id: 'turn-1', role: 'learner', text: 'Explain closures and then quiz me.' },
    {
      id: 'turn-2',
      role: 'assistant',
      text: 'Here is a concrete example before I ask you to explain it.',
      tutor: PRESENT_EFFECTS[0],
    },
    { id: 'turn-3', role: 'learner', text: 'Answer submitted for feedback.' },
    {
      id: 'turn-4',
      role: 'assistant',
      text: 'I reviewed your answer. Confirm or change the suggested outcome below.',
      tutor: ASSESSMENT_EFFECT,
    },
    { id: 'study-step-1', role: 'study', text: step.title, step },
    { id: 'turn-5', role: 'learner', text: 'I have two weeks for a JavaScript interview.' },
    {
      id: 'offer-1',
      role: 'assistant',
      text: 'I can draft a learning program from that goal.',
      tutor: {
        kind: 'program',
        goal: 'I have two weeks to prepare for a JavaScript interview and I struggle with asynchronous code.',
      },
      tutorProgram: program,
    },
  ];
  const tutor: TutorWorkspaceActions = {
    busyMessageId: null,
    disabledReason: null,
    activeStep: stepActive ? { id: step.id, revision: step.revision } : null,
    onConfirmAssessment: (input) => {
      setStep((current) => ({
        ...current,
        phase: 'completed',
        outcome: input.outcome,
      }));
      setLastAction(`Confirmed ${input.outcome} for step ${input.stepId}.`);
    },
    onDismissEffect: (messageId, effect) => {
      setLastAction(`Dismissed ${effect.kind} on ${messageId}.`);
    },
    onGenerateProgram: (messageId) => {
      setLastAction(`Generation requested for ${messageId}.`);
      setProgram(programState('ready', { record: READY_RECORD, reviewToken: 'review-token-1' }));
    },
    onCancelProgram: (input) => setLastAction(`Cancel ${input.generationId}.`),
    onRejectProgram: (input) => {
      setLastAction(`Rejected ${input.generationId}.`);
      setProgram(programState('rejected', { record: { ...READY_RECORD, status: 'rejected' } }));
    },
    onReviseProgram: (input) => {
      setLastAction(`Revision requested: ${input.instruction}`);
      setProgram(
        programState('ready', {
          record: { ...READY_RECORD, instruction: input.instruction },
          reviewToken: 'review-token-2',
        }),
      );
    },
    onApplyProgram: (input) => {
      setLastAction(`Applied with ${input.reviewToken}.`);
      setProgram(programState('applied', { record: { ...READY_RECORD, status: 'applied' } }));
    },
    onRetryProgram: (input) => {
      setLastAction(`Retry requested for ${input.generationId} on ${input.messageId}.`);
    },
    onStartLearning: () => setLastAction('Start learning requested.'),
    onCheckLevel: () => setLastAction('Check my level requested.'),
    onOpenGraph: () => setLastAction('Open graph requested.'),
  };
  return (
    <StoryPreview fullscreen>
      <SessionWorkspace
        title="Tutor workspace"
        messages={messages}
        sidebarOpen={false}
        onToggleSidebar={() => undefined}
        draft={draft}
        onDraftChange={setDraft}
        onSend={() => setLastAction('Answer submitted for feedback.')}
        onStop={() => setLastAction('Stop requested.')}
        busy={false}
        canSend
        reviewModelId="tutor-model"
        onSubmitManually={() => setLastAction('Answer submitted manually without tutor feedback.')}
        tutor={tutor}
        study={{
          interactiveStepId: stepActive ? step.id : null,
          busyStepId: null,
          disabledReason: null,
          onConfirm: (stepId, outcome: StudyOutcome) => {
            setStep((current) => ({ ...current, phase: 'completed', outcome }));
            setLastAction(`Manual outcome ${outcome} for ${stepId}.`);
          },
        }}
        composerTutor={{
          access: { enabled: true, available: true },
          onConfigure: () => setLastAction('Open tutor settings.'),
        }}
        studyNotice={<Alert title="Preview action" message={lastAction} />}
      />
    </StoryPreview>
  );
}

const meta = {
  title: 'Components/Tutor',
  component: PresentDemo,
  parameters: { renderer: 'react' },
} satisfies StoryLiteMeta;

export default meta;

type Story = StoryLiteStoryDefinition;

export const Present: Story = { render: () => <PresentDemo /> };
export const Assessment: Story = { render: () => <AssessmentDemo /> };
export const ProgramOffer: Story = { render: () => <ProgramOfferDemo /> };
export const ProgramReview: Story = { render: () => <ProgramReviewDemo /> };
export const ProgramReviewNoToken: Story = { render: () => <ProgramReviewNoTokenDemo /> };
export const ProgramStates: Story = { render: () => <ProgramStatesDemo /> };
export const ProgramReviewManyConcepts: Story = {
  render: () => <ProgramReviewManyConceptsDemo />,
};
export const ProgramMultipleOffers: Story = {
  render: () => <ProgramMultipleOffersDemo />,
};
export const Consent: Story = { render: () => <ConsentDemo /> };
export const ConsentUnavailable: Story = { render: () => <ConsentDemo available={false} /> };
export const ConsentError: Story = { render: () => <ConsentErrorDemo /> };
export const ConsentLoading: Story = {
  render: () => (
    <StoryPreview>
      <TutorAccessControl access={null} loading modelLabel="GPT-4o" onChange={() => undefined} />
    </StoryPreview>
  ),
};
export const ComposerOn: Story = {
  render: () => <ComposerStateDemo access={{ enabled: true, available: true }} />,
};
export const ComposerOff: Story = {
  render: () => <ComposerStateDemo access={{ enabled: false, available: true }} />,
};
export const ComposerUnavailable: Story = {
  render: () => (
    <ComposerStateDemo
      access={{ enabled: false, available: false, reason: 'Unsupported provider for tutor tools.' }}
    />
  ),
};
export const ComposerLoading: Story = {
  render: () => <ComposerStateDemo access={null} loading />,
};
export const ComposerError: Story = {
  render: () => <ComposerStateDemo access={null} error="Could not read tutor access." />,
};
export const WorkspaceTutor: Story = { render: () => <WorkspaceTutorDemo /> };
export const ComposerFailure: Story = {
  render: () => <ComposerFailureDemo />,
};
