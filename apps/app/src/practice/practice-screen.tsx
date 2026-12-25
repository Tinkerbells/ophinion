// New file (not derived from Paseo): manual learning session destination inside the app shell.

import { useEffect, useRef } from 'react';
import { observer } from 'mobx-react-lite';
import type {
  AttemptOutcome,
  MasteryState,
  PlanReason,
} from '@ophinion/protocol/learning/descriptor';
import {
  Alert,
  Button,
  Field,
  Inline,
  ListDetail,
  LoadingState,
  Pane,
  PressRow,
  Section,
  SegmentedControl,
  ShellTopBar,
  Stack,
  StatusBadge,
  Text,
  type StatusBadgeTone,
} from '@ophinion/ui';

import { useShellModel } from '../shell/context';
import type { PracticeModel, PracticePlanItem } from './model';
import { usePracticeModel } from './provider';

const PLAN_REASON_LABELS: Record<PlanReason, string> = {
  relearn: 'Relearn',
  review: 'Review',
  new: 'New',
};

const MASTERY_LABELS: Record<MasteryState, string> = {
  unseen: 'Unseen',
  learning: 'Learning',
  reviewing: 'Reviewing',
  mastered: 'Mastered',
};

const OUTCOME_OPTIONS: readonly { readonly label: string; readonly value: AttemptOutcome }[] = [
  { label: 'Correct', value: 'correct' },
  { label: 'Partial', value: 'partial' },
  { label: 'Incorrect', value: 'incorrect' },
];

const OUTCOME_LABELS: Record<AttemptOutcome, string> = {
  correct: 'Correct',
  partial: 'Partial',
  incorrect: 'Incorrect',
};

const NO_REFERENCE_MESSAGE = 'No reference provided for this concept.';
const NO_NEXT_ITEM_MESSAGE = 'Nothing else is due right now';
const UNCERTAIN_ATTEMPT_FALLBACK =
  'The save could not be confirmed. Refresh and check your progress before starting another attempt.';
const UNCERTAIN_CONCEPT_FALLBACK =
  'The concept save could not be confirmed. Refresh before trying again.';

interface ConnectionPresentation {
  readonly label: string;
  readonly tone: StatusBadgeTone | undefined;
}

function connectionPresentation(status: PracticeModel['connectionStatus']): ConnectionPresentation {
  switch (status) {
    case 'connecting':
      return { label: 'Connecting', tone: 'warning' };
    case 'ready':
      return { label: 'Connected', tone: 'success' };
    case 'reconnecting':
      return { label: 'Reconnecting', tone: 'warning' };
    case 'error':
      return { label: 'Connection failed', tone: 'danger' };
    default:
      return { label: 'Disconnected', tone: undefined };
  }
}

const RefreshFailure = observer(function RefreshFailure({
  model,
  title = 'Plan could not refresh',
  message,
  variant = 'outline',
  size = 'md',
}: {
  readonly model: PracticeModel;
  readonly title?: string;
  readonly message: string;
  readonly variant?: 'accent' | 'outline';
  readonly size?: 'sm' | 'md';
}) {
  return (
    <Stack gap={2}>
      <Alert title={title} message={message} />
      <Inline gap={2}>
        <Button
          size={size}
          variant={variant}
          onPress={() => void model.retryRefresh()}
          busy={model.refreshing}
          disabled={model.refreshing}
        >
          Retry refresh
        </Button>
      </Inline>
    </Stack>
  );
});

const ConnectionPanel = observer(function ConnectionPanel({
  model,
  focusHeading,
}: {
  readonly model: PracticeModel;
  readonly focusHeading: boolean;
}) {
  const badge = connectionPresentation(model.connectionStatus);
  const busy = model.connecting || model.connectionStatus === 'connecting';
  const failure = model.connectError ?? model.connectionError;

  return (
    <Pane scroll>
      <Stack gap={5}>
        <Stack gap={2}>
          <Text variant="title" focusOnMount={focusHeading}>
            Connect to your daemon
          </Text>
          <Inline gap={2}>
            <StatusBadge label={badge.label} tone={badge.tone} />
          </Inline>
          <Text muted measure>
            Practice uses your own concepts and the daemon's live plan.
          </Text>
        </Stack>
        <Stack gap={3}>
          <Field
            label="Daemon endpoint"
            value={model.endpointDraft}
            onChangeText={model.setEndpointDraft}
            placeholder="ws://127.0.0.1:4317"
          />
          <Field
            label="Access token"
            secureTextEntry
            value={model.tokenDraft}
            onChangeText={model.setTokenDraft}
          />
        </Stack>
        {failure ? <Alert title="Connection failed" message={failure} /> : null}
        <Inline gap={2}>
          <Button
            onPress={() => void model.connect()}
            busy={busy}
            disabled={busy || model.writeInFlight}
          >
            Connect
          </Button>
        </Inline>
        <Text variant="caption" muted>
          Loopback ws:// or trusted secure wss:// endpoints only. The token stays in memory for this
          session.
        </Text>
      </Stack>
    </Pane>
  );
});

const PlanLoading = observer(function PlanLoading({ model }: { readonly model: PracticeModel }) {
  const badge = connectionPresentation(model.connectionStatus);
  return (
    <Pane>
      <Stack gap={4} fill>
        <Inline gap={2}>
          <StatusBadge label={badge.label} tone={badge.tone} />
        </Inline>
        <LoadingState label="Loading plan" />
      </Stack>
    </Pane>
  );
});

const PlanFailed = observer(function PlanFailed({ model }: { readonly model: PracticeModel }) {
  const badge = connectionPresentation(model.connectionStatus);
  const message = model.snapshotError ?? model.refreshError ?? 'Try refreshing your plan.';
  let heading = 'Plan unavailable';
  let alertTitle = 'Plan unavailable';
  if (model.initialWriteUncertain) {
    heading = 'Concept save status uncertain';
    alertTitle = 'Concept save status uncertain';
  }
  return (
    <Pane scroll>
      <Stack gap={4}>
        <Text key={heading} variant="title" focusOnMount>
          {heading}
        </Text>
        <Inline gap={2}>
          <StatusBadge label={badge.label} tone={badge.tone} />
        </Inline>
        <RefreshFailure model={model} title={alertTitle} message={message} variant="accent" />
      </Stack>
    </Pane>
  );
});

const InitialConceptHeading = observer(function InitialConceptHeading({
  model,
  heading,
  message,
}: {
  readonly model: PracticeModel;
  readonly heading: string;
  readonly message: string;
}) {
  const badge = connectionPresentation(model.connectionStatus);
  return (
    <Stack gap={2}>
      <Text key={heading} variant="title" focusOnMount>
        {heading}
      </Text>
      <Inline gap={2}>
        <StatusBadge label={badge.label} tone={badge.tone} />
        {model.creating ? <StatusBadge label="Saving" tone="warning" /> : null}
        {model.refreshing ? <StatusBadge label="Refreshing plan" tone="warning" /> : null}
      </Inline>
      <Text muted measure>
        {message}
      </Text>
      {model.connectionStatus === 'reconnecting' ? (
        <Alert
          title="Reconnecting"
          message="Showing the last confirmed state while reconnecting."
        />
      ) : null}
    </Stack>
  );
});

const InitialConceptFields = observer(function InitialConceptFields({
  model,
}: {
  readonly model: PracticeModel;
}) {
  return (
    <Stack gap={3}>
      <Field
        label="Concept title"
        value={model.initialTitle}
        onChangeText={model.updateInitialTitle}
        error={model.initialTitleError}
      />
      <Field
        label="Reference (optional)"
        multiline
        value={model.initialReference}
        onChangeText={model.updateInitialReference}
        error={model.initialReferenceError}
      />
    </Stack>
  );
});

const InitialConceptReadOnly = observer(function InitialConceptReadOnly({
  model,
}: {
  readonly model: PracticeModel;
}) {
  const title = model.initialTitle.trim().length > 0 ? model.initialTitle : 'No title entered.';
  const reference =
    model.initialReference.trim().length > 0 ? model.initialReference : 'No reference provided.';
  return (
    <Stack gap={3}>
      <Section title="Concept title">
        <Text measure>{title}</Text>
      </Section>
      <Section title="Reference (optional)">
        <Text measure>{reference}</Text>
      </Section>
    </Stack>
  );
});

const InitialConceptUncertain = observer(function InitialConceptUncertain({
  model,
}: {
  readonly model: PracticeModel;
}) {
  const refreshFailed = model.refreshError !== null;
  return (
    <Pane scroll>
      <Stack gap={5}>
        <InitialConceptHeading
          model={model}
          heading="Concept save status uncertain"
          message="Refresh your plan to check whether the concept was saved. Your entered values are kept."
        />
        <Alert
          title="Concept save status uncertain"
          message={model.initialError ?? UNCERTAIN_CONCEPT_FALLBACK}
        />
        <InitialConceptReadOnly model={model} />
        <Inline gap={2}>
          <Button
            variant={refreshFailed ? 'accent' : 'outline'}
            onPress={() => void model.retryRefresh()}
            busy={model.refreshing}
            disabled={model.refreshing}
          >
            Retry refresh
          </Button>
        </Inline>
      </Stack>
    </Pane>
  );
});

const InitialConceptAccepted = observer(function InitialConceptAccepted({
  model,
}: {
  readonly model: PracticeModel;
}) {
  const refreshFailed = model.refreshError !== null;
  return (
    <Pane scroll>
      <Stack gap={5}>
        <InitialConceptHeading
          model={model}
          heading="Concept saved"
          message="Your concept was saved. Refreshing your plan to confirm it."
        />
        {refreshFailed ? (
          <RefreshFailure
            model={model}
            title="Concept saved, but your plan could not refresh"
            message={model.refreshError ?? 'Try refreshing your plan.'}
            variant="accent"
          />
        ) : null}
        <InitialConceptReadOnly model={model} />
      </Stack>
    </Pane>
  );
});

const InitialConceptForm = observer(function InitialConceptForm({
  model,
}: {
  readonly model: PracticeModel;
}) {
  const refreshFailed = model.refreshError !== null;
  const fresh = model.planFresh;
  return (
    <Pane scroll>
      <Stack gap={5}>
        <InitialConceptHeading
          model={model}
          heading="No concepts yet"
          message="Add your first concept to start practicing. A reference is optional and stays hidden until you ask to reveal it."
        />
        {refreshFailed ? (
          <RefreshFailure
            model={model}
            message={model.refreshError ?? 'Try refreshing your plan.'}
            variant="accent"
          />
        ) : null}
        {model.initialError ? (
          <Alert title="Concept not saved" message={model.initialError} />
        ) : null}
        {model.creating ? (
          <InitialConceptReadOnly model={model} />
        ) : (
          <InitialConceptFields model={model} />
        )}
        <Inline gap={2}>
          <Button
            variant={refreshFailed ? 'outline' : 'accent'}
            onPress={() => void model.saveInitialConcept()}
            busy={model.creating}
            disabled={!fresh}
          >
            Save concept
          </Button>
        </Inline>
        <Text variant="caption" muted>
          You can practice the concept once the daemon confirms it in your plan.
        </Text>
      </Stack>
    </Pane>
  );
});

const InitialConceptPanel = observer(function InitialConceptPanel({
  model,
}: {
  readonly model: PracticeModel;
}) {
  if (model.initialWriteUncertain) return <InitialConceptUncertain model={model} />;
  if (model.initialAccepted) return <InitialConceptAccepted model={model} />;
  return <InitialConceptForm model={model} />;
});

const NothingDuePanel = observer(function NothingDuePanel({
  model,
}: {
  readonly model: PracticeModel;
}) {
  const badge = connectionPresentation(model.connectionStatus);
  const refreshFailed = model.refreshError !== null;
  return (
    <Pane scroll>
      <Stack gap={5}>
        <Stack gap={2}>
          <Text variant="title" focusOnMount>
            Nothing is due right now
          </Text>
          <Inline gap={2}>
            <StatusBadge label={badge.label} tone={badge.tone} />
            {model.refreshing ? <StatusBadge label="Refreshing plan" tone="warning" /> : null}
          </Inline>
          <Text muted measure>
            Your graph has concepts, but the daemon has no eligible items in your plan right now.
            Refresh to check again.
          </Text>
        </Stack>
        {model.connectionStatus === 'reconnecting' ? (
          <Alert
            title="Reconnecting"
            message="Showing the last confirmed plan while reconnecting."
          />
        ) : null}
        {refreshFailed ? (
          <RefreshFailure
            model={model}
            message={model.refreshError ?? 'Try refreshing your plan.'}
            variant="accent"
          />
        ) : null}
        <Inline gap={2}>
          <Button
            variant={refreshFailed ? 'outline' : 'accent'}
            onPress={() => void model.refresh()}
            busy={model.refreshing}
            disabled={model.refreshing}
          >
            Refresh plan
          </Button>
        </Inline>
      </Stack>
    </Pane>
  );
});

const RecallStatusAlerts = observer(function RecallStatusAlerts({
  model,
  unavailable,
  uncertain,
  refreshFailed,
}: {
  readonly model: PracticeModel;
  readonly unavailable: boolean;
  readonly uncertain: boolean;
  readonly refreshFailed: boolean;
}) {
  return (
    <>
      {unavailable ? (
        <Alert
          title="This concept is no longer in your plan"
          message="Your draft is kept. Return to the plan to choose an available concept."
        />
      ) : null}
      {model.connectionStatus === 'reconnecting' ? (
        <Alert title="Reconnecting" message="Reconnect before saving your attempt." />
      ) : null}
      {uncertain ? (
        <Alert
          title="Save status uncertain"
          message={model.saveError ?? UNCERTAIN_ATTEMPT_FALLBACK}
        />
      ) : null}
      {model.snapshot === 'loading' ? (
        <Inline gap={2}>
          <StatusBadge label="Updating your plan" tone="warning" />
        </Inline>
      ) : null}
      {model.refreshing && model.snapshot === 'ready' ? (
        <Inline gap={2}>
          <StatusBadge label="Refreshing plan" tone="warning" />
        </Inline>
      ) : null}
      {!uncertain && refreshFailed ? (
        <RefreshFailure model={model} message={model.refreshError ?? 'Try refreshing your plan.'} />
      ) : null}
    </>
  );
});

const RecallActions = observer(function RecallActions({
  model,
  unavailable,
  uncertain,
  refreshFailed,
  fresh,
}: {
  readonly model: PracticeModel;
  readonly unavailable: boolean;
  readonly uncertain: boolean;
  readonly refreshFailed: boolean;
  readonly fresh: boolean;
}) {
  if (unavailable) {
    return (
      <Inline gap={2}>
        <Button onPress={model.backToPlan}>Return to plan</Button>
      </Inline>
    );
  }
  if (uncertain) {
    return (
      <Inline gap={2}>
        <Button
          variant={refreshFailed ? 'accent' : 'outline'}
          onPress={() => void model.retryRefresh()}
          busy={model.refreshing}
          disabled={model.refreshing}
        >
          Retry refresh
        </Button>
        <Button
          variant={refreshFailed ? 'outline' : 'accent'}
          onPress={model.backToPlan}
          disabled={!fresh}
        >
          Return to plan
        </Button>
      </Inline>
    );
  }
  return (
    <Inline gap={2}>
      <Button
        onPress={() => void model.submitAttempt()}
        busy={model.pending}
        disabled={model.pending || !fresh}
      >
        Save attempt
      </Button>
    </Inline>
  );
});

const RecallPanel = observer(function RecallPanel({
  model,
  item,
}: {
  readonly model: PracticeModel;
  readonly item: PracticePlanItem;
}) {
  const revealed = model.referenceRevealed;
  const referenceText = model.reference && model.reference.length > 0 ? model.reference : null;
  const unavailable = model.eligibilityChanged;
  const uncertain = model.attemptUncertain;
  const refreshFailed = model.refreshError !== null;
  const readOnly = model.pending || uncertain;
  const fresh = model.planFresh;

  return (
    <Stack gap={5}>
      <Stack gap={2}>
        <Text key={`recall:${item.conceptId}`} variant="title" focusOnMount>
          {item.title}
        </Text>
        <Inline gap={2}>
          <StatusBadge
            label={PLAN_REASON_LABELS[item.reason]}
            tone={item.reason === 'relearn' ? 'warning' : undefined}
          />
          <Text variant="caption" muted>
            {`Mastery: ${MASTERY_LABELS[item.mastery]} · Topic: ${item.topic}`}
          </Text>
        </Inline>
        <Text muted measure>
          Explain this concept from memory before revealing the reference.
        </Text>
      </Stack>
      <RecallStatusAlerts
        model={model}
        unavailable={unavailable}
        uncertain={uncertain}
        refreshFailed={refreshFailed}
      />
      {readOnly ? (
        <>
          <Section title="Your explanation">
            <Text measure>{model.draft}</Text>
          </Section>
          <Section title="Reference">
            <Text measure>
              {revealed ? (referenceText ?? NO_REFERENCE_MESSAGE) : 'Hidden until you reveal it.'}
            </Text>
          </Section>
          <Section title="Self-assessment">
            <Text>{model.outcome ? OUTCOME_LABELS[model.outcome] : 'Not rated'}</Text>
          </Section>
        </>
      ) : (
        <>
          <Field
            label="Your explanation"
            multiline
            large
            value={model.draft}
            onChangeText={model.updateDraft}
            error={model.draftError}
            placeholder="Explain it in your own words."
          />
          <Stack gap={2}>
            {revealed ? (
              <>
                <Text variant="label" muted>
                  Reference
                </Text>
                <Text key={`reference:${item.conceptId}`} measure focusOnMount>
                  {referenceText ?? NO_REFERENCE_MESSAGE}
                </Text>
              </>
            ) : (
              <>
                <Inline gap={2}>
                  <Button variant="outline" onPress={model.revealReference}>
                    Reveal reference
                  </Button>
                </Inline>
                <Text variant="caption" muted>
                  The reference stays hidden until you ask for it.
                </Text>
              </>
            )}
          </Stack>
          <SegmentedControl
            label="Self-assessment"
            options={OUTCOME_OPTIONS}
            value={model.outcome}
            onChange={model.setOutcome}
          />
        </>
      )}
      {model.outcomeError ? (
        <Alert title="Choose a self-assessment before saving." message={model.outcomeError} />
      ) : null}
      {model.saveError && !unavailable && !uncertain ? (
        <Alert title="Attempt not saved" message={model.saveError} />
      ) : null}
      {model.pending ? (
        <Inline gap={2}>
          <StatusBadge label="Saving" tone="warning" />
        </Inline>
      ) : null}
      <RecallActions
        model={model}
        unavailable={unavailable}
        uncertain={uncertain}
        refreshFailed={refreshFailed}
        fresh={fresh}
      />
    </Stack>
  );
});

const ConfirmedPanel = observer(function ConfirmedPanel({
  model,
  item,
}: {
  readonly model: PracticeModel;
  readonly item: PracticePlanItem;
}) {
  const refreshFailed = model.refreshError !== null;
  const refreshPending = model.refreshing;
  const waitingForPlan = model.snapshot !== 'ready' || refreshPending || refreshFailed;
  const next = model.nextItem;
  const outcomeLabel = model.outcome ? OUTCOME_LABELS[model.outcome] : null;

  return (
    <Stack gap={5}>
      <Stack gap={2}>
        <Text key={`confirmed:${item.conceptId}`} variant="title" focusOnMount>
          Progress saved
        </Text>
        <Inline gap={2}>
          <StatusBadge label="Saved" tone="success" />
          {outcomeLabel ? <StatusBadge label={outcomeLabel} /> : null}
        </Inline>
        <Text muted measure>{`Your attempt for ${item.title} was recorded.`}</Text>
      </Stack>
      {model.connectionStatus === 'reconnecting' ? (
        <Alert title="Reconnecting" message="Progress is saved. Reconnect to refresh your plan." />
      ) : null}
      {refreshFailed ? (
        <RefreshFailure
          model={model}
          title="Progress saved, but your plan could not refresh"
          message={model.refreshError ?? 'Try refreshing your plan before continuing.'}
          variant="accent"
        />
      ) : null}
      {refreshPending && !refreshFailed ? (
        <Inline gap={2}>
          <StatusBadge label="Refreshing plan" tone="warning" />
        </Inline>
      ) : null}
      {!waitingForPlan ? (
        <Stack gap={1}>
          <Text variant="label" muted>
            Next recommendation
          </Text>
          <Text measure>{next ? `Next: ${next.title}` : NO_NEXT_ITEM_MESSAGE}</Text>
        </Stack>
      ) : null}
      <Inline gap={2}>
        <Button
          variant={refreshFailed ? 'outline' : 'accent'}
          onPress={() => {
            model.continueToNext();
          }}
          disabled={!next || waitingForPlan}
        >
          Continue
        </Button>
        <Button variant="outline" onPress={model.finishSession}>
          Finish
        </Button>
      </Inline>
    </Stack>
  );
});

const PlanRow = observer(function PlanRow({
  model,
  item,
  selected,
  selectable,
}: {
  readonly model: PracticeModel;
  readonly item: PracticePlanItem;
  readonly selected: boolean;
  readonly selectable: boolean;
}) {
  return (
    <Stack gap={1}>
      <PressRow
        wrap
        disabled={!selectable}
        label={`${item.position}. ${item.title} — ${PLAN_REASON_LABELS[item.reason]}`}
        selected={selected}
        onPress={() => {
          model.startRecall(item.conceptId);
        }}
      />
      <Text variant="caption" muted>
        {`Mastery: ${MASTERY_LABELS[item.mastery]} · Topic: ${item.topic}`}
      </Text>
    </Stack>
  );
});

const PlanListStatus = observer(function PlanListStatus({
  model,
  selected,
}: {
  readonly model: PracticeModel;
  readonly selected: PracticePlanItem | null;
}) {
  if (selected !== null) return null;
  return (
    <>
      {model.connectionStatus === 'reconnecting' ? (
        <Alert title="Reconnecting" message="Showing the last confirmed plan while reconnecting." />
      ) : null}
      {model.snapshot === 'loading' ? <StatusBadge label="Loading plan" tone="warning" /> : null}
      {model.refreshing && model.snapshot === 'ready' ? (
        <StatusBadge label="Refreshing plan" tone="warning" />
      ) : null}
      {model.refreshError && !model.attemptAccepted ? (
        <RefreshFailure model={model} message={model.refreshError} size="sm" />
      ) : null}
    </>
  );
});

const PlanPanel = observer(function PlanPanel({ model }: { readonly model: PracticeModel }) {
  const badge = connectionPresentation(model.connectionStatus);
  const selected = model.selected;
  const confirmed = model.stage === 'confirmed' && model.attemptAccepted;
  const canSelect = model.stage === 'plan' && model.planFresh;

  const list = (
    <Stack gap={5}>
      <Stack gap={2}>
        <Text
          key={selected === null ? 'plan:list' : 'plan:selected'}
          variant="title"
          focusOnMount={selected === null}
        >
          Your plan
        </Text>
        <Text muted measure>
          Choose a concept to explain from memory, then rate your recall.
        </Text>
      </Stack>
      <Inline gap={2}>
        <StatusBadge label={badge.label} tone={badge.tone} />
        <Button
          size="sm"
          variant="outline"
          onPress={() => void model.refresh()}
          busy={model.refreshing}
          disabled={model.refreshing || model.initialBusy || model.connectionStatus !== 'ready'}
        >
          Refresh plan
        </Button>
      </Inline>
      <PlanListStatus model={model} selected={selected} />
      <Stack gap={0}>
        {model.plan.map((item) => (
          <PlanRow
            key={item.conceptId}
            model={model}
            item={item}
            selected={selected?.conceptId === item.conceptId}
            selectable={canSelect}
          />
        ))}
      </Stack>
    </Stack>
  );

  let detail = (
    <Stack gap={4}>
      <Text variant="title">Choose a concept</Text>
      <Text muted measure>
        Select a concept from your plan to practice recall.
      </Text>
    </Stack>
  );
  if (selected) {
    detail = confirmed ? (
      <ConfirmedPanel model={model} item={selected} />
    ) : (
      <RecallPanel model={model} item={selected} />
    );
  }

  return (
    <ListDetail
      list={list}
      detail={detail}
      showDetail={selected !== null}
      onBack={() => {
        if (!model.pending) model.backToPlan();
      }}
    />
  );
});

const ConnectedContent = observer(function ConnectedContent({
  model,
}: {
  readonly model: PracticeModel;
}) {
  if (model.selected && model.stage !== 'plan') return <PlanPanel model={model} />;
  if (model.snapshot === 'loading') return <PlanLoading model={model} />;
  if (model.snapshot === 'failed') return <PlanFailed model={model} />;
  if (model.emptyGraph) return <InitialConceptPanel model={model} />;
  if (model.nothingDue) return <NothingDuePanel model={model} />;
  if (model.plan.length === 0) return <PlanLoading model={model} />;
  return <PlanPanel model={model} />;
});

export const PracticeScreen = observer(function PracticeScreen() {
  const model = usePracticeModel();
  const shell = useShellModel();
  const connected = model.connectionStatus === 'ready' || model.connectionStatus === 'reconnecting';
  const showDisconnect =
    model.connectionStatus === 'connecting' ||
    model.connectionStatus === 'ready' ||
    model.connectionStatus === 'reconnecting';
  const seenConnectedRef = useRef(false);

  useEffect(() => {
    if (connected) seenConnectedRef.current = true;
  }, [connected]);

  return (
    <Stack gap={0} fill>
      <ShellTopBar
        title="Practice"
        sidebarOpen={shell.sidebarOpen}
        onToggleSidebar={shell.toggleSidebar}
        actions={
          showDisconnect ? (
            <Button
              size="sm"
              variant="outline"
              onPress={model.disconnect}
              disabled={model.writeInFlight}
            >
              Disconnect
            </Button>
          ) : undefined
        }
      />
      {connected ? (
        <ConnectedContent model={model} />
      ) : (
        <ConnectionPanel model={model} focusHeading={seenConnectedRef.current} />
      )}
    </Stack>
  );
});
