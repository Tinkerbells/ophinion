// New file (not derived from Paseo): StoryLite preview of chat-first study home, inline cards,
// contextual answer/ask composer intent and study actions without a model or provider.

import { useState } from 'react';
import type { StoryLiteMeta, StoryLiteStoryDefinition } from '@storylite/storylite';
import {
  Alert,
  Button,
  Inline,
  SessionWorkspace,
  Stack,
  StudyFirstConceptForm,
  StudyHomePanel,
  StudyStepCard,
  Text,
  type ComposerAttachment,
  type ComposerIntent,
  type StudyEmptyReason,
  type StudyHomeRecommendation,
  type StudyHomeResume,
  type StudyOutcome,
  type StudyPlacementConcept,
  type StudyStep,
  type StudyWorkspaceActions,
  type ShellMessage,
} from '@ophinion/ui';
import { StoryPreview } from './StoryPreview';

const NO_MODEL_REASON =
  'No model is configured yet. Configure a provider and model before sending.';

const PLACEMENT_CONCEPTS: readonly StudyPlacementConcept[] = [
  { id: 'scope', title: 'Function scope', topic: 'JavaScript', mastery: 'learning' },
  { id: 'closures', title: 'Closures', topic: 'JavaScript', mastery: 'unseen' },
  { id: 'utility', title: 'Marginal utility', topic: 'Economics', mastery: 'mastered' },
];

const RESUME: StudyHomeResume = {
  sessionId: 'study-session',
  sessionTitle: 'Interview warm-up',
  conceptTitle: 'Closure scope',
  topic: 'JavaScript',
  reason: 'review',
  phase: 'awaiting_answer',
  mode: 'recall',
};

const CLOSURES_REFERENCE =
  'A closure keeps a reference to the lexical environment where its function was created, so captured bindings stay reachable after the outer function returns.';

const LIVED_EXPERIENCE_REFERENCE =
  'Price a purchase by its opportunity cost; the next best alternative forgone is the real cost, not the money spent.';

const NEXT_RECOMMENDATION: StudyHomeRecommendation = {
  title: 'Lexical scope',
  reason: 'review',
  topic: 'JavaScript',
};

function HomeDemo() {
  const [resume, setResume] = useState<StudyHomeResume | null>(RESUME);
  const [recommendation, setRecommendation] = useState<StudyHomeRecommendation | null>(null);
  const [empty, setEmpty] = useState<StudyEmptyReason | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  return (
    <StoryPreview>
      <Stack gap={4}>
        <StudyHomePanel
          resume={resume}
          recommendation={recommendation}
          empty={empty}
          nextReviewAt={empty === 'nothing_due' ? 'Tomorrow, 09:00' : undefined}
          unmetPrerequisites={empty === 'nothing_due' ? ['Function scope'] : undefined}
          onContinue={() => {
            setPickerOpen(false);
            setNotice('Continue requested for Closure scope');
          }}
          onStart={() => {
            setResume(null);
            setEmpty(null);
            setRecommendation(NEXT_RECOMMENDATION);
            setNotice('Continue requested for due review Lexical scope');
          }}
          onNext={() => {
            setPickerOpen(false);
            setEmpty('exhausted');
          }}
          onReview={() => {
            setPickerOpen(false);
            setEmpty('no_reviews');
          }}
          onCheckLevel={() => {
            setEmpty(null);
            setPickerOpen((open) => !open);
          }}
          onRefresh={() => setEmpty(null)}
          onFinish={() => {
            setEmpty(null);
            setNotice('Session finished');
          }}
          placementPicker={
            pickerOpen
              ? {
                  concepts: PLACEMENT_CONCEPTS,
                  focusHeading: true,
                  onCancel: () => setPickerOpen(false),
                  onRefresh: () => setNotice('Concepts refreshed'),
                  onSelect: (conceptId) => {
                    setPickerOpen(false);
                    setNotice(`Diagnostic started for ${conceptId}`);
                  },
                }
              : null
          }
        />
        <Alert title="Preview action" message={notice ?? 'Choose any direct action.'} />
        <Inline gap={2}>
          <Button
            variant="outline"
            size="sm"
            onPress={() => {
              setResume(RESUME);
              setRecommendation(null);
              setEmpty(null);
              setPickerOpen(false);
            }}
          >
            Restore resume
          </Button>
          <Button
            variant="outline"
            size="sm"
            onPress={() => {
              setResume(null);
              setRecommendation(NEXT_RECOMMENDATION);
              setEmpty(null);
              setPickerOpen(false);
            }}
          >
            Show recommendation
          </Button>
        </Inline>
      </Stack>
    </StoryPreview>
  );
}

function FirstConceptDemo() {
  const [title, setTitle] = useState('');
  const [reference, setReference] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [titleError, setTitleError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);

  function submit() {
    if (title.trim().length === 0) {
      setTitleError('Enter a concept title.');
      return;
    }
    setTitleError(null);
    setError(null);
    setSaved(true);
    setRefreshing(false);
    setConfirmed(true);
  }

  return (
    <StoryPreview>
      <Stack gap={4}>
        <StudyFirstConceptForm
          title={title}
          reference={reference}
          onTitleChange={(value) => {
            setTitle(value);
            setTitleError(null);
          }}
          onReferenceChange={setReference}
          onSubmit={submit}
          titleError={titleError}
          error={error}
          saved={saved}
          confirmed={confirmed}
          refreshing={refreshing}
          refreshError={refreshError}
          onRetryRefresh={() => {
            setRefreshError(null);
            setConfirmed(true);
          }}
        />
        <Inline gap={2}>
          <Button
            variant="outline"
            size="sm"
            onPress={() => {
              setSaved(false);
              setConfirmed(false);
              setRefreshing(false);
              setRefreshError('The plan service did not respond.');
            }}
          >
            Reset to form
          </Button>
          <Button
            variant="outline"
            size="sm"
            onPress={() => {
              setSaved(true);
              setConfirmed(false);
              setRefreshing(true);
              setError(null);
            }}
          >
            Show refreshing
          </Button>
          <Button
            variant="outline"
            size="sm"
            onPress={() => {
              setSaved(false);
              setConfirmed(false);
              setError('The concept was refused. Your input is kept.');
            }}
          >
            Show refused save
          </Button>
        </Inline>
      </Stack>
    </StoryPreview>
  );
}

const COMPLETED_STEP: StudyStep = {
  id: 'step-completed',
  sessionId: 'history-session',
  conceptId: 'closures',
  conceptVersion: 'v1',
  title: 'Closure scope',
  topic: 'JavaScript',
  prompt: 'What does a closure capture when it outlives its outer call?',
  mode: 'recall',
  reason: 'review',
  phase: 'completed',
  revision: 4,
  answer: 'It keeps the variables from the scope where the function was defined.',
  revealed: true,
  reference: CLOSURES_REFERENCE,
  outcome: 'correct',
  syncId: 12,
  readOnly: true,
};

const SKIPPED_STEP: StudyStep = {
  id: 'step-skipped',
  sessionId: 'history-session',
  conceptId: 'promises',
  conceptVersion: 'v2',
  title: 'Promise scheduling',
  topic: 'JavaScript',
  prompt: 'In what order do microtasks and macrotasks run?',
  mode: 'recall',
  reason: 'new',
  phase: 'skipped',
  revision: 2,
  revealed: false,
  readOnly: true,
};

const DIAGNOSTIC_COMPLETED: StudyStep = {
  id: 'step-diagnostic',
  sessionId: 'history-session',
  conceptId: 'utility',
  conceptVersion: 'v1',
  title: 'Marginal utility',
  topic: 'Economics',
  prompt: 'Explain when consuming one more unit stops increasing satisfaction.',
  mode: 'diagnostic',
  reason: 'diagnostic',
  phase: 'completed',
  revision: 1,
  answer: '',
  revealed: true,
  reference: LIVED_EXPERIENCE_REFERENCE,
  outcome: 'incorrect',
  readOnly: true,
};

const ACTIVE_OFFLINE_STEP: StudyStep = {
  id: 'step-offline',
  sessionId: 'offline-session',
  conceptId: 'pricing',
  conceptVersion: 'v1',
  title: 'Opportunity cost',
  topic: 'Economics',
  prompt: 'What is the true cost of choosing one option over another?',
  mode: 'recall',
  reason: 'relearn',
  phase: 'awaiting_answer',
  revision: 3,
  revealed: false,
};

function CardStatesDemo() {
  return (
    <StoryPreview>
      <Stack gap={4}>
        <StudyStepCard step={COMPLETED_STEP} interactive={false} />
        <StudyStepCard step={SKIPPED_STEP} interactive={false} />
        <StudyStepCard step={DIAGNOSTIC_COMPLETED} interactive={false} />
        <StudyStepCard
          step={ACTIVE_OFFLINE_STEP}
          disabledReason="Disconnected. Reconnect to continue."
          notice={{ title: 'Reconnecting', message: 'Showing the last known step.' }}
          onReveal={() => undefined}
          onSkip={() => undefined}
          onFinish={() => undefined}
        />
      </Stack>
    </StoryPreview>
  );
}

const DIAGNOSTIC_STEP: StudyStep = {
  id: 'step-diagnostic',
  sessionId: 'study-session',
  conceptId: 'utility',
  conceptVersion: 'v1',
  title: 'Marginal utility',
  topic: 'Economics',
  prompt: 'Explain when consuming one more unit stops increasing satisfaction.',
  mode: 'diagnostic',
  reason: 'diagnostic',
  phase: 'awaiting_answer',
  revision: 1,
  revealed: false,
};

function WorkspaceDemo({ initialStep }: { readonly initialStep?: StudyStep }) {
  const [step, setStep] = useState<StudyStep>(
    () =>
      initialStep ?? {
        id: 'step-1',
        sessionId: 'study-session',
        conceptId: 'closures',
        conceptVersion: 'v1',
        title: 'Closure scope',
        topic: 'JavaScript',
        prompt: 'Explain what a closure captures and why the captured value stays available.',
        mode: 'recall',
        reason: 'review',
        phase: 'awaiting_answer',
        revision: 1,
        revealed: false,
      },
  );
  const [focusStepId, setFocusStepId] = useState<string | null>(null);
  const [intent, setIntent] = useState<ComposerIntent>('answer');
  const [drafts, setDrafts] = useState<{ answer: string; ask: string }>({
    answer: '',
    ask: 'How is this different from a global variable?',
  });
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<{ title: string; message: string } | null>(null);
  const [configureNotice, setConfigureNotice] = useState(false);
  const [attachments, setAttachments] = useState<readonly ComposerAttachment[]>([]);

  const messages: readonly ShellMessage[] = [
    {
      id: 'm1',
      role: 'learner',
      text: 'Can we review closures before the interview?',
    },
    {
      id: 'm2',
      role: 'assistant',
      text: 'Yes. Answer the prompt below from memory first.',
    },
    {
      id: 'study-entry-1',
      role: 'study',
      text: step.title,
      step,
    },
  ];

  const answerable =
    step.phase === 'awaiting_answer' ||
    step.phase === 'discussing' ||
    step.phase === 'awaiting_assessment';

  const study: StudyWorkspaceActions = {
    interactiveStepId: step.id,
    focusStepId,
    disabledReason: null,
    notice,
    onBegin: () => {
      setStep((current) => ({
        ...current,
        phase: 'awaiting_answer',
        revision: current.revision + 1,
      }));
      setNotice(null);
    },
    onReveal: () => {
      setStep((current) => ({
        ...current,
        revealed: true,
        reference: current.mode === 'diagnostic' ? LIVED_EXPERIENCE_REFERENCE : CLOSURES_REFERENCE,
        revision: current.revision + 1,
      }));
    },
    onSkip: () => {
      setStep((current) => ({
        ...current,
        phase: 'skipped',
        outcome: undefined,
        revision: current.revision + 1,
      }));
      setNotice(null);
    },
    onConfirm: (_stepId, outcome: StudyOutcome) => {
      setStep((current) => ({
        ...current,
        phase: 'completed',
        outcome,
        revision: current.revision + 1,
      }));
    },
    onContinue: () => {
      setStep({
        id: 'step-2',
        sessionId: 'study-session',
        conceptId: 'lexical-scope',
        conceptVersion: 'v1',
        title: 'Lexical scope',
        topic: 'JavaScript',
        prompt: 'Where does JavaScript look up a variable name?',
        mode: 'recall',
        reason: 'new',
        phase: 'awaiting_answer',
        revision: 1,
        revealed: false,
      });
      setFocusStepId('step-2');
      setIntent('answer');
      setNotice(null);
    },
    onFinish: () => {
      setNotice({
        title: 'Session finished',
        message: 'The unfinished step stays available to resume later.',
      });
    },
  };

  function send() {
    if (answerable) {
      setSending(true);
      const answer = drafts.answer;
      setStep((current) => ({
        ...current,
        answer,
        phase: 'awaiting_assessment',
        revision: current.revision + 1,
      }));
      setDrafts((current) => ({ ...current, answer: '' }));
      setSending(false);
      return;
    }
    setNotice({
      title: 'Question not sent',
      message: NO_MODEL_REASON,
    });
  }

  return (
    <StoryPreview fullscreen>
      <SessionWorkspace
        title="Study workspace"
        messages={messages}
        sidebarOpen={false}
        onToggleSidebar={() => undefined}
        draft={drafts[intent]}
        onDraftChange={(value) => setDrafts((current) => ({ ...current, [intent]: value }))}
        onSend={send}
        onStop={() => undefined}
        busy={false}
        canSend={false}
        disabledReason={intent === 'ask' ? NO_MODEL_REASON : null}
        onConfigure={() => setConfigureNotice(true)}
        intent={intent}
        onIntentChange={setIntent}
        answerIntent={
          answerable
            ? {
                stepId: step.id,
                title: step.title,
                mode: step.mode,
                required: step.mode === 'recall',
                canSubmit: true,
                submitReason: null,
              }
            : null
        }
        sending={sending}
        attachments={attachments}
        onAttachmentsChange={setAttachments}
        study={study}
        studyNotice={
          notice === null ? undefined : <Alert title={notice.title} message={notice.message} />
        }
        failureMessage={null}
        emptyTitle="Start a learning session"
        emptyMessage="Ask a question or start learning without a model."
      />
      {configureNotice ? (
        <Text variant="caption" muted>
          Configuration route opened from composer.
        </Text>
      ) : null}
    </StoryPreview>
  );
}

function EmptySessionDemo() {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  return (
    <StoryPreview fullscreen>
      <SessionWorkspace
        title="Empty session"
        messages={[]}
        sidebarOpen={false}
        onToggleSidebar={() => undefined}
        draft=""
        onDraftChange={() => undefined}
        onSend={() => undefined}
        onStop={() => undefined}
        busy={false}
        canSend={false}
        disabledReason={NO_MODEL_REASON}
        onConfigure={() => setNotice('Configuration opened')}
        emptyTitle="Start a learning session"
        emptyMessage="No model is configured. Direct study actions still work."
        emptyActions={
          <Stack gap={3}>
            <StudyHomePanel
              recommendation={NEXT_RECOMMENDATION}
              onStart={() => setNotice('Start requested')}
              onNext={() => setNotice('Next requested')}
              onReview={() => setNotice('Review requested')}
              onCheckLevel={() => {
                setNotice(null);
                setPickerOpen(true);
              }}
              placementPicker={
                pickerOpen
                  ? {
                      concepts: PLACEMENT_CONCEPTS,
                      focusHeading: true,
                      onCancel: () => setPickerOpen(false),
                      onRefresh: () => setNotice('Concepts refreshed'),
                      onSelect: (conceptId) => {
                        setPickerOpen(false);
                        setNotice(`Diagnostic started for ${conceptId}`);
                      },
                    }
                  : null
              }
            />
            {notice === null ? null : <Alert title="Preview action" message={notice} />}
          </Stack>
        }
      />
    </StoryPreview>
  );
}

function GraphEmptyDemo() {
  const [title, setTitle] = useState('');
  const [reference, setReference] = useState('');
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [titleError, setTitleError] = useState<string | null>(null);

  function submit() {
    if (title.trim().length === 0) {
      setTitleError('Enter a concept title.');
      return;
    }
    setTitleError(null);
    setError(null);
    setSaved(true);
  }

  return (
    <StoryPreview>
      <StudyHomePanel
        graphEmpty
        firstConcept={{
          title,
          reference,
          onTitleChange: (value) => {
            setTitle(value);
            setTitleError(null);
          },
          onReferenceChange: setReference,
          onSubmit: submit,
          saved,
          titleError,
          error,
          confirmed: false,
          refreshing: false,
          refreshError: null,
        }}
      />
    </StoryPreview>
  );
}

const LONG_UNBROKEN = 'Supercalifragilisticexpialidocious'.repeat(8);

function LongTitleDemo() {
  return (
    <StoryPreview fullscreen>
      <SessionWorkspace
        title="Long title"
        messages={[]}
        sidebarOpen={false}
        onToggleSidebar={() => undefined}
        draft=""
        onDraftChange={() => undefined}
        onSend={() => undefined}
        onStop={() => undefined}
        busy={false}
        canSend
        emptyTitle="Start a learning session"
        emptyMessage="Long unbroken recommendation titles must wrap inside the action area."
        emptyActions={
          <StudyHomePanel
            recommendation={{
              title: LONG_UNBROKEN,
              reason: 'new',
              topic: LONG_UNBROKEN,
            }}
            onStart={() => undefined}
            onNext={() => undefined}
            onReview={() => undefined}
            onCheckLevel={() => undefined}
          />
        }
      />
    </StoryPreview>
  );
}

const meta = {
  title: 'Components/Study',
  component: HomeDemo,
  parameters: { renderer: 'react' },
} satisfies StoryLiteMeta;

export default meta;

type Story = StoryLiteStoryDefinition;

export const Default: Story = { render: () => <HomeDemo /> };
export const FirstConcept: Story = { render: () => <FirstConceptDemo /> };
export const CardStates: Story = { render: () => <CardStatesDemo /> };
export const Workspace: Story = { render: () => <WorkspaceDemo /> };
export const Diagnostic: Story = { render: () => <WorkspaceDemo initialStep={DIAGNOSTIC_STEP} /> };
export const EmptySession: Story = { render: () => <EmptySessionDemo /> };
export const GraphEmpty: Story = { render: () => <GraphEmptyDemo /> };
export const LongTitle: Story = { render: () => <LongTitleDemo /> };
