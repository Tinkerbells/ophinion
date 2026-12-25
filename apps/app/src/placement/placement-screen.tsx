// New file (not derived from Paseo): diagnostic placement destination inside the app shell.

import { useEffect, useRef, useState } from 'react';
import { observer } from 'mobx-react-lite';
import type { AttemptOutcome, MasteryState } from '@ophinion/protocol/learning/descriptor';
import {
  Alert,
  Button,
  Field,
  Inline,
  LoadingState,
  Pane,
  PressRow,
  Section,
  SegmentedControl,
  ShellTopBar,
  Stack,
  StatusBadge,
  Text,
} from '@ophinion/ui';

import { ConnectionPanel, connectionPresentation } from '../learning/connection-panel';
import { useLearningConnection } from '../learning/connection-provider';
import { useShellModel } from '../shell/context';
import type { PlacementConcept } from './model';
import { PlacementModel } from './model';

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
const UNCERTAIN_FALLBACK =
  'The save could not be confirmed. Refresh and check your progress before trying again.';

const RefreshFailure = observer(function RefreshFailure({
  model,
  title = 'Progress could not refresh',
  message,
  variant = 'outline',
  size = 'md',
}: {
  readonly model: PlacementModel;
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

const PlacementLoading = observer(function PlacementLoading({
  model,
}: {
  readonly model: PlacementModel;
}) {
  const badge = connectionPresentation(model.connectionStatus);
  return (
    <Pane>
      <Stack gap={4} fill>
        <Stack gap={2}>
          <Text key="loading" variant="title" focusOnMount>
            Loading placement
          </Text>
          <Inline gap={2}>
            <StatusBadge label={badge.label} tone={badge.tone} />
          </Inline>
        </Stack>
        <LoadingState label="Loading concepts" />
      </Stack>
    </Pane>
  );
});

const PlacementFailed = observer(function PlacementFailed({
  model,
}: {
  readonly model: PlacementModel;
}) {
  const badge = connectionPresentation(model.connectionStatus);
  const message = model.snapshotError ?? model.refreshError ?? 'Try refreshing placement data.';
  return (
    <Pane scroll>
      <Stack gap={4}>
        <Stack gap={2}>
          <Text key="failed" variant="title" focusOnMount>
            Placement unavailable
          </Text>
          <Inline gap={2}>
            <StatusBadge label={badge.label} tone={badge.tone} />
          </Inline>
          <Text muted measure>
            Placement could not load your confirmed concepts. Refresh to try again.
          </Text>
        </Stack>
        <RefreshFailure
          model={model}
          title="Placement unavailable"
          message={message}
          variant="accent"
        />
      </Stack>
    </Pane>
  );
});

const PlacementEmpty = observer(function PlacementEmpty({
  model,
}: {
  readonly model: PlacementModel;
}) {
  const badge = connectionPresentation(model.connectionStatus);
  const refreshFailed = model.refreshError !== null;
  return (
    <Pane scroll>
      <Stack gap={5}>
        <Stack gap={2}>
          <Text key="empty" variant="title" focusOnMount>
            No concepts to place yet
          </Text>
          <Inline gap={2}>
            <StatusBadge label={badge.label} tone={badge.tone} />
            {model.refreshing ? <StatusBadge label="Refreshing concepts" tone="warning" /> : null}
          </Inline>
          <Text muted measure>
            Add concepts in Graph before running placement. Placement does not invent concepts.
          </Text>
        </Stack>
        {model.connectionStatus === 'reconnecting' ? (
          <Alert
            title="Reconnecting"
            message="Showing the last confirmed graph while reconnecting."
          />
        ) : null}
        {refreshFailed ? (
          <RefreshFailure
            model={model}
            message={model.refreshError ?? 'Try refreshing placement data.'}
            variant="accent"
          />
        ) : null}
        <Inline gap={2}>
          <Button
            variant="outline"
            onPress={() => void model.refresh()}
            busy={model.refreshing}
            disabled={model.refreshing}
          >
            Refresh
          </Button>
        </Inline>
      </Stack>
    </Pane>
  );
});

const ConceptList = observer(function ConceptList({ model }: { readonly model: PlacementModel }) {
  const badge = connectionPresentation(model.connectionStatus);
  const refreshFailed = model.refreshError !== null;
  return (
    <Pane scroll>
      <Stack gap={5}>
        <Stack gap={2}>
          <Text key="list" variant="title" focusOnMount>
            Choose a concept to diagnose
          </Text>
          <Inline gap={2}>
            <StatusBadge label={badge.label} tone={badge.tone} />
            {model.refreshing ? <StatusBadge label="Refreshing concepts" tone="warning" /> : null}
            <Button
              size="sm"
              variant="outline"
              onPress={() => void model.refresh()}
              busy={model.refreshing}
              disabled={model.refreshing || model.connectionStatus !== 'ready'}
            >
              Refresh
            </Button>
          </Inline>
          <Text muted measure>
            Pick a concept, assess what you already know and record a diagnostic placement. Correct
            placement masters known material; partial or incorrect placement schedules
            re-explanation.
          </Text>
        </Stack>
        {model.connectionStatus === 'reconnecting' ? (
          <Alert
            title="Reconnecting"
            message="Showing the last confirmed graph while reconnecting."
          />
        ) : null}
        {refreshFailed ? (
          <RefreshFailure
            model={model}
            message={model.refreshError ?? 'Try refreshing placement data.'}
            variant="accent"
          />
        ) : null}
        {model.conceptGroups.map((group) => (
          <Section key={group.topic} title={group.topic}>
            <Stack gap={0}>
              {group.concepts.map((concept) => (
                <Stack key={concept.id} gap={1}>
                  <PressRow
                    wrap
                    disabled={!model.graphFresh}
                    label={`${concept.title} — ${MASTERY_LABELS[concept.mastery]}`}
                    selected={model.selected?.id === concept.id}
                    onPress={() => {
                      model.selectConcept(concept.id);
                    }}
                  />
                  <Text variant="caption" muted>
                    {`Mastery: ${MASTERY_LABELS[concept.mastery]} · Topic: ${concept.topic}`}
                  </Text>
                </Stack>
              ))}
            </Stack>
          </Section>
        ))}
      </Stack>
    </Pane>
  );
});

const ReferenceDisclosure = observer(function ReferenceDisclosure({
  model,
  concept,
}: {
  readonly model: PlacementModel;
  readonly concept: PlacementConcept;
}) {
  if (model.referenceRevealed) {
    return (
      <Section title="Reference">
        <Text key={`reference:${concept.id}`} measure focusOnMount>
          {model.reference ?? NO_REFERENCE_MESSAGE}
        </Text>
      </Section>
    );
  }
  return (
    <Stack gap={2}>
      <Inline gap={2}>
        <Button variant="outline" onPress={model.revealReference}>
          Reveal reference
        </Button>
      </Inline>
      <Text variant="caption" muted>
        The reference stays hidden until you ask for it and revealing records nothing.
      </Text>
    </Stack>
  );
});

const DiagnosePanel = observer(function DiagnosePanel({
  model,
  concept,
}: {
  readonly model: PlacementModel;
  readonly concept: PlacementConcept;
}) {
  const badge = connectionPresentation(model.connectionStatus);
  const refreshFailed = model.refreshError !== null;
  return (
    <Pane scroll>
      <Stack gap={5}>
        <Stack gap={2}>
          <Text key={`diagnose:${concept.id}`} variant="title" focusOnMount>
            {concept.title}
          </Text>
          <Inline gap={2}>
            <StatusBadge label={badge.label} tone={badge.tone} />
            {model.refreshing ? <StatusBadge label="Refreshing concepts" tone="warning" /> : null}
            <Text variant="caption" muted>
              {`Mastery: ${MASTERY_LABELS[concept.mastery]} · Topic: ${concept.topic}`}
            </Text>
          </Inline>
          <Text muted measure>
            Explain what you know, reveal the reference if needed, and rate your understanding.
            Nothing is recorded until you save.
          </Text>
        </Stack>
        {model.connectionStatus === 'reconnecting' ? (
          <Alert title="Reconnecting" message="Reconnect before saving your placement." />
        ) : null}
        {refreshFailed ? (
          <RefreshFailure
            model={model}
            message={model.refreshError ?? 'Try refreshing placement data.'}
            variant="accent"
          />
        ) : null}
        {model.saveError ? <Alert title="Placement not saved" message={model.saveError} /> : null}
        <Field
          label="Your explanation (optional)"
          multiline
          large
          value={model.draft}
          onChangeText={model.updateDraft}
          error={model.draftError}
          placeholder="Explain it in your own words."
        />
        <ReferenceDisclosure model={model} concept={concept} />
        <SegmentedControl
          label="Self-assessment"
          options={OUTCOME_OPTIONS}
          value={model.outcome}
          onChange={model.setOutcome}
        />
        {model.outcomeError ? (
          <Alert title="Choose a self-assessment before saving." message={model.outcomeError} />
        ) : null}
        <Inline gap={2}>
          <Button
            variant={refreshFailed ? 'outline' : 'accent'}
            onPress={() => void model.submitAttempt()}
            busy={model.pending}
            disabled={model.pending || !model.graphFresh}
          >
            Save placement
          </Button>
          <Button
            variant="outline"
            onPress={() => {
              model.backToConcepts();
            }}
          >
            Back to concepts
          </Button>
        </Inline>
      </Stack>
    </Pane>
  );
});

const PendingPanel = observer(function PendingPanel({
  model,
  concept,
}: {
  readonly model: PlacementModel;
  readonly concept: PlacementConcept;
}) {
  const badge = connectionPresentation(model.connectionStatus);
  const outcomeLabel = model.outcome ? OUTCOME_LABELS[model.outcome] : 'Not rated';
  return (
    <Pane scroll>
      <Stack gap={5}>
        <Stack gap={2}>
          <Text key={`pending:${concept.id}`} variant="title" focusOnMount>
            {concept.title}
          </Text>
          <Inline gap={2}>
            <StatusBadge label={badge.label} tone={badge.tone} />
            <StatusBadge label="Saving" tone="warning" />
          </Inline>
          <Text muted measure>
            Saving your placement. Duplicate submissions are disabled.
          </Text>
        </Stack>
        <Section title="Your explanation (optional)">
          <Text measure>
            {model.draft.trim().length > 0 ? model.draft : 'No explanation entered.'}
          </Text>
        </Section>
        <Section title="Reference">
          <Text measure>
            {model.referenceRevealed
              ? (model.reference ?? NO_REFERENCE_MESSAGE)
              : 'Hidden until you reveal it.'}
          </Text>
        </Section>
        <Section title="Self-assessment">
          <Text>{outcomeLabel}</Text>
        </Section>
        <Inline gap={2}>
          <Button onPress={() => void model.submitAttempt()} busy disabled>
            Save placement
          </Button>
        </Inline>
      </Stack>
    </Pane>
  );
});

const UnavailablePanel = observer(function UnavailablePanel({
  model,
  concept,
}: {
  readonly model: PlacementModel;
  readonly concept: PlacementConcept;
}) {
  const outcomeLabel = model.outcome ? OUTCOME_LABELS[model.outcome] : 'Not rated';
  return (
    <Pane scroll>
      <Stack gap={5}>
        <Stack gap={2}>
          <Text key={`unavailable:${concept.id}`} variant="title" focusOnMount>
            Concept no longer available
          </Text>
          <Text muted measure>
            This concept was removed from the graph before saving. Your draft is kept and nothing
            was submitted for another concept.
          </Text>
        </Stack>
        <Alert
          title="This concept is no longer available"
          message="Return to concepts to choose an available concept. Your draft is kept here until you return."
        />
        <Section title="Your explanation (optional)">
          <Text measure>
            {model.draft.trim().length > 0 ? model.draft : 'No explanation entered.'}
          </Text>
        </Section>
        <Section title="Self-assessment">
          <Text>{outcomeLabel}</Text>
        </Section>
        <Inline gap={2}>
          <Button
            onPress={() => {
              model.backToConcepts();
            }}
          >
            Return to concepts
          </Button>
        </Inline>
      </Stack>
    </Pane>
  );
});

const ConfirmedPanel = observer(function ConfirmedPanel({
  model,
  concept,
}: {
  readonly model: PlacementModel;
  readonly concept: PlacementConcept;
}) {
  const badge = connectionPresentation(model.connectionStatus);
  const refreshFailed = model.refreshError !== null;
  const outcomeLabel = model.outcome ? OUTCOME_LABELS[model.outcome] : null;
  const refreshed = model.graphFresh;
  const current = refreshed ? model.currentConcept : null;
  let progressText = 'This concept is no longer in the graph.';
  if (current !== null) {
    const source = current.masterySource === 'diagnostic' ? ' (by diagnostic)' : '';
    const relearn = current.needsReexplanation ? ' · Re-explanation required' : '';
    progressText = `Mastery: ${MASTERY_LABELS[current.mastery]}${source}${relearn} · Topic: ${current.topic}`;
  }
  return (
    <Pane scroll>
      <Stack gap={5}>
        <Stack gap={2}>
          <Text key={`confirmed:${concept.id}`} variant="title" focusOnMount>
            Placement saved
          </Text>
          <Inline gap={2}>
            <StatusBadge label={badge.label} tone={badge.tone} />
            <StatusBadge label="Saved" tone="success" />
            {outcomeLabel ? <StatusBadge label={outcomeLabel} /> : null}
          </Inline>
          <Text muted measure>{`Your placement for ${concept.title} was recorded.`}</Text>
        </Stack>
        {model.connectionStatus === 'reconnecting' ? (
          <Alert
            title="Reconnecting"
            message="Placement is saved. Reconnect to refresh your progress."
          />
        ) : null}
        {refreshFailed ? (
          <RefreshFailure
            model={model}
            title="Placement saved, but progress could not refresh"
            message={model.refreshError ?? 'Try refreshing placement data before continuing.'}
            variant="accent"
          />
        ) : null}
        {model.refreshing && !refreshFailed ? (
          <Inline gap={2}>
            <StatusBadge label="Refreshing progress" tone="warning" />
          </Inline>
        ) : null}
        {refreshed ? (
          <Section title="Updated progress">
            <Text measure>{progressText}</Text>
          </Section>
        ) : null}
        <Inline gap={2}>
          <Button
            variant={refreshFailed ? 'outline' : 'accent'}
            onPress={() => {
              model.diagnoseAnother();
            }}
            disabled={!model.graphFresh}
          >
            Diagnose another
          </Button>
          <Button
            variant="outline"
            onPress={() => {
              model.backToConcepts();
            }}
          >
            Back to concepts
          </Button>
        </Inline>
      </Stack>
    </Pane>
  );
});

const UncertainPanel = observer(function UncertainPanel({
  model,
  concept,
}: {
  readonly model: PlacementModel;
  readonly concept: PlacementConcept;
}) {
  const badge = connectionPresentation(model.connectionStatus);
  const refreshFailed = model.refreshError !== null;
  const outcomeLabel = model.outcome ? OUTCOME_LABELS[model.outcome] : 'Not rated';
  const unavailable = model.eligibilityChanged;
  const canRetry = model.graphFresh && model.uncertainReconciled && !unavailable;
  return (
    <Pane scroll>
      <Stack gap={5}>
        <Stack gap={2}>
          <Text
            key={`uncertain:${concept.id}:${unavailable}:${model.uncertainReconciled}`}
            variant="title"
            focusOnMount
          >
            Save status uncertain
          </Text>
          <Inline gap={2}>
            <StatusBadge label={badge.label} tone={badge.tone} />
            <StatusBadge label="Unconfirmed" tone="warning" />
            <StatusBadge label={outcomeLabel} />
          </Inline>
          <Text muted measure>
            Your draft is kept. Refreshing checks whether the placement was recorded before you try
            again.
          </Text>
        </Stack>
        {model.connectionStatus === 'reconnecting' ? (
          <Alert title="Reconnecting" message="Reconnect to confirm your placement." />
        ) : null}
        <Alert title="Save status uncertain" message={model.saveError ?? UNCERTAIN_FALLBACK} />
        {refreshFailed ? (
          <RefreshFailure
            model={model}
            title="Progress could not refresh"
            message={model.refreshError ?? 'Try refreshing placement data before trying again.'}
            variant="accent"
          />
        ) : null}
        {model.refreshing && !refreshFailed ? (
          <Inline gap={2}>
            <StatusBadge label="Refreshing progress" tone="warning" />
          </Inline>
        ) : null}
        {unavailable ? (
          <Alert
            title="This concept is no longer available"
            message="Your draft is kept. Return to concepts to choose an available concept."
          />
        ) : null}
        <Section title="Your explanation (optional)">
          <Text measure>
            {model.draft.trim().length > 0 ? model.draft : 'No explanation entered.'}
          </Text>
        </Section>
        {model.referenceRevealed ? (
          <Section title="Reference">
            <Text measure>{model.reference ?? NO_REFERENCE_MESSAGE}</Text>
          </Section>
        ) : null}
        <Section title="Self-assessment">
          <Text>{outcomeLabel}</Text>
        </Section>
        <Inline gap={2}>
          {canRetry ? (
            <Button
              onPress={() => void model.submitAttempt()}
              busy={model.pending}
              disabled={model.pending || !model.graphFresh}
            >
              Save placement
            </Button>
          ) : null}
          <Button
            variant={unavailable ? 'accent' : 'outline'}
            onPress={() => {
              model.backToConcepts();
            }}
            disabled={!model.graphFresh}
          >
            Return to concepts
          </Button>
        </Inline>
      </Stack>
    </Pane>
  );
});

const DiagnosticFlow = observer(function DiagnosticFlow({
  model,
}: {
  readonly model: PlacementModel;
}) {
  const selected = model.selected;
  if (selected === null) return <ConceptList model={model} />;
  if (model.stage === 'confirmed' && model.attemptAccepted) {
    return <ConfirmedPanel model={model} concept={selected} />;
  }
  if (model.stage === 'uncertain') return <UncertainPanel model={model} concept={selected} />;
  if (model.eligibilityChanged) return <UnavailablePanel model={model} concept={selected} />;
  if (model.stage === 'pending') return <PendingPanel model={model} concept={selected} />;
  return <DiagnosePanel model={model} concept={selected} />;
});

const ConnectedPlacement = observer(function ConnectedPlacement({
  model,
}: {
  readonly model: PlacementModel;
}) {
  if (model.selected !== null && model.stage !== 'list') {
    return <DiagnosticFlow model={model} />;
  }
  if (model.snapshot === 'loading') return <PlacementLoading model={model} />;
  if (model.snapshot === 'failed') return <PlacementFailed model={model} />;
  if (model.emptyGraph) return <PlacementEmpty model={model} />;
  return <ConceptList model={model} />;
});

export const PlacementScreen = observer(function PlacementScreen() {
  const connection = useLearningConnection();
  const [model] = useState(() => new PlacementModel(connection));
  useEffect(() => {
    model.start();
    return () => {
      model.dispose();
    };
  }, [model]);
  const shell = useShellModel();
  const connected = model.connectionStatus === 'ready' || model.connectionStatus === 'reconnecting';
  const showDisconnect =
    !model.desktop &&
    (model.connectionStatus === 'connecting' ||
      model.connectionStatus === 'ready' ||
      model.connectionStatus === 'reconnecting');
  const seenConnectedRef = useRef(false);

  useEffect(() => {
    if (connected) seenConnectedRef.current = true;
  }, [connected]);

  return (
    <Stack gap={0} fill>
      <ShellTopBar
        title="Placement"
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
      {connected && model.connectError !== null ? (
        <Pane padding={3} fill={false}>
          <Alert title="Disconnect refused" message={model.connectError} />
        </Pane>
      ) : null}
      {connected ? (
        <ConnectedPlacement model={model} />
      ) : (
        <ConnectionPanel
          model={model}
          focusHeading={seenConnectedRef.current}
          description="Placement uses your confirmed concepts to self-assess what you already know."
        />
      )}
    </Stack>
  );
});
