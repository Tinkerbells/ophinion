// New file (not derived from Paseo): inline committed study step card for the chat transcript.

import { useState } from 'react';
import { View } from 'react-native';
import { localizeMessage, useMessages } from '../../../messages';
import type { LearningDocument } from '@ophinion/protocol/llm';

import { useTheme } from '../../../theme';
import { Button } from '../controls/button';
import { PressRow } from '../controls/row';
import { SegmentedControl, type SegmentedControlOption } from '../controls/selection';
import { Alert, StatusBadge } from '../feedback';
import { Inline, Section, Stack, Text } from '../layout';
import { AdaptiveModalSheet } from '../overlays';
import {
  showsAssessment,
  showsBegin,
  showsDocumentReveal,
  showsMenuReveal,
  showsOutcomeActions,
  showsSkip,
  STUDY_OUTCOME_MESSAGES,
  STUDY_OUTCOME_TONES,
  STUDY_REASON_MESSAGES,
  studyReasonTone,
} from './copy';
import { ExerciseActivityView } from './exercise-activity';
import { activeExerciseControls, isActiveExerciseStage } from './exercise-logic';
import { LearningDocumentView } from './learning-document';
import {
  documentIsStructured,
  editableLearningForStep,
  learningWidgetsForStep,
} from './learning-document-logic';
import type {
  LearningInteraction,
  StudyNotice,
  StudyOutcome,
  StudyStep,
  StudyStepCardProps,
} from './types';

const OUTCOME_VALUES: readonly StudyOutcome[] = ['correct', 'partial', 'incorrect'];
interface StepHandlers {
  readonly onBegin?: StudyStepCardProps['onBegin'];
  readonly onReveal?: StudyStepCardProps['onReveal'];
  readonly onSkip?: StudyStepCardProps['onSkip'];
  readonly onConfirm?: StudyStepCardProps['onConfirm'];
  readonly onContinue?: StudyStepCardProps['onContinue'];
  readonly onFinish?: StudyStepCardProps['onFinish'];
}

interface StepVisibility {
  readonly reveal: boolean;
  readonly begin: boolean;
  readonly assessment: boolean;
  readonly skip: boolean;
  readonly continue: boolean;
  readonly finish: boolean;
  readonly awaitingHint: boolean;
}

function resolveStepVisibility(
  step: StudyStep,
  active: boolean,
  handlers: StepHandlers,
  documentStructured: boolean,
): StepVisibility {
  const reveal = showsMenuReveal(step, active) && handlers.onReveal !== undefined;
  const begin = active && showsBegin(step.phase) && handlers.onBegin !== undefined;
  const assessment = active && showsAssessment(step.phase) && handlers.onConfirm !== undefined;
  const skip = active && showsSkip(step.phase) && handlers.onSkip !== undefined;
  const next = active && showsOutcomeActions(step.phase) && handlers.onContinue !== undefined;
  const finish = active && handlers.onFinish !== undefined;
  const awaitingHint =
    active &&
    step.phase === 'awaiting_answer' &&
    handlers.onConfirm !== undefined &&
    !documentStructured;
  return {
    reveal,
    begin,
    assessment,
    skip,
    continue: next,
    finish,
    awaitingHint,
  };
}

interface AssessmentControlsProps {
  readonly stepId: string;
  readonly locked: boolean;
  readonly onConfirm?: (stepId: string, outcome: StudyOutcome) => void;
}

/** Re-keyed by step id and revision so stale choices cannot confirm a revised answer. */
function AssessmentControls({ stepId, locked, onConfirm }: AssessmentControlsProps) {
  const colors = useTheme();
  const t = useMessages();
  const outcomeOptions: readonly SegmentedControlOption<StudyOutcome>[] = OUTCOME_VALUES.map(
    (value) => ({ label: t(STUDY_OUTCOME_MESSAGES[value]), value }),
  );
  const [outcome, setOutcome] = useState<StudyOutcome | null>(null);
  const [touched, setTouched] = useState(false);

  function handleConfirm() {
    if (locked) return;
    if (outcome === null) {
      setTouched(true);
      return;
    }
    onConfirm?.(stepId, outcome);
  }

  return (
    <Stack gap={3}>
      <SegmentedControl
        label={t('selfAssessment')}
        options={outcomeOptions}
        value={outcome}
        onChange={(next) => {
          setOutcome(next);
          setTouched(false);
        }}
        disabled={locked}
      />
      {touched && outcome === null ? (
        <Text variant="label" ink={colors.statusWarning}>
          {t('missingAssessment')}
        </Text>
      ) : null}
      <Inline gap={2}>
        <Button variant="accent" onPress={handleConfirm} disabled={locked}>
          {t('confirmOutcomeAction')}
        </Button>
      </Inline>
    </Stack>
  );
}

function StepBadges({
  step,
  busy,
  revealed,
}: {
  readonly step: StudyStep;
  readonly busy: boolean;
  readonly revealed: boolean;
}) {
  const t = useMessages();
  return (
    <Inline gap={2}>
      <StatusBadge
        label={t(STUDY_REASON_MESSAGES[step.reason])}
        tone={studyReasonTone(step.reason)}
      />
      {step.readOnly ? <StatusBadge label={t('readOnlySnapshot')} /> : null}
      {revealed ? <StatusBadge label={t('referenceRevealed')} /> : null}
      {step.phase === 'completed' && step.outcome !== undefined ? (
        <StatusBadge
          label={t(STUDY_OUTCOME_MESSAGES[step.outcome])}
          tone={STUDY_OUTCOME_TONES[step.outcome]}
        />
      ) : null}
      {step.phase === 'skipped' ? <StatusBadge label={t('skippedBadge')} tone="warning" /> : null}
      {busy ? <StatusBadge label={t('saving')} tone="warning" /> : null}
    </Inline>
  );
}

function StepHeader({
  step,
  busy,
  focusHeading,
}: {
  readonly step: StudyStep;
  readonly busy: boolean;
  readonly focusHeading: boolean;
}) {
  const t = useMessages();
  return (
    <View className="gap-2">
      <Text variant="title" focusOnMount={focusHeading}>
        {step.title}
      </Text>
      <StepBadges step={step} busy={busy} revealed={step.revealed} />
      <Text variant="caption" muted>
        {t('topicLabel', { topic: step.topic })}
      </Text>
    </View>
  );
}

function StepAnswerSection({ step }: { readonly step: StudyStep }) {
  const t = useMessages();
  if (step.answer === undefined) return null;
  const diagnostic = step.mode === 'diagnostic';
  const title = t(diagnostic ? 'yourExplanation' : 'yourAnswer');
  const emptyText = t(diagnostic ? 'noExplanation' : 'noAnswer');
  const text = step.answer.trim().length > 0 ? step.answer : emptyText;
  return (
    <Section title={title}>
      <Text measure>{text}</Text>
    </Section>
  );
}

function StepAlerts({
  error,
  notice,
  reason,
  active,
}: {
  readonly error: StudyNotice | null | undefined;
  readonly notice: StudyNotice | null | undefined;
  readonly reason: string | null;
  readonly active: boolean;
}) {
  const t = useMessages();
  return (
    <>
      {error ? <Alert title={error.title} message={error.message} /> : null}
      {notice ? <Alert title={notice.title} message={notice.message} /> : null}
      {active && reason !== null ? (
        <Text variant="caption" muted>
          {localizeMessage(reason, t)}
        </Text>
      ) : null}
    </>
  );
}

interface StepActionRowProps {
  readonly step: StudyStep;
  readonly busy: boolean;
  readonly visibility: StepVisibility;
  readonly locked: boolean;
  readonly handlers: StepHandlers;
  readonly onOpenActions: () => void;
}

function StepActionRow({
  step,
  busy,
  visibility,
  locked,
  handlers,
  onOpenActions,
}: StepActionRowProps) {
  const t = useMessages();
  const finished = visibility.continue || (visibility.finish && !visibility.begin);
  const menu = visibility.reveal || visibility.skip || (visibility.finish && !finished);
  if (
    !visibility.begin &&
    !visibility.skip &&
    !visibility.continue &&
    !visibility.finish &&
    !visibility.reveal
  ) {
    return null;
  }
  return (
    <Inline gap={2}>
      {visibility.begin ? (
        <Button variant="accent" onPress={() => handlers.onBegin?.(step.id)} disabled={locked}>
          {t('beginAction')}
        </Button>
      ) : null}
      {visibility.continue ? (
        <Button
          variant="accent"
          hint={t('continueHint')}
          onPress={() => handlers.onContinue?.(step.id)}
          disabled={locked}
        >
          {t('continue')}
        </Button>
      ) : null}
      {finished && visibility.finish ? (
        <Button
          variant="quiet"
          hint={t('finishHint')}
          disabled={busy}
          onPress={() => handlers.onFinish?.(step.id)}
        >
          {t('finish')}
        </Button>
      ) : null}
      {menu ? (
        <Button
          variant="outline"
          onPress={onOpenActions}
          disabled={locked}
          testID={`study-card-actions-${step.id}`}
          hint={t('stepHint')}
        >
          {t('study')}
        </Button>
      ) : null}
    </Inline>
  );
}

interface StepPromptSectionProps {
  readonly step: StudyStep;
  readonly document: LearningDocument | undefined;
  readonly embedded: boolean;
  readonly learning: LearningInteraction | undefined;
  readonly widgets: readonly string[];
  readonly locked: boolean;
  readonly revealAllowed: boolean;
  readonly onReveal?: (stepId: string) => void;
}

interface StepStandardSectionsProps extends StepPromptSectionProps {
  readonly awaitingHint: boolean;
}

function StepStandardSections({
  step,
  document,
  embedded,
  learning,
  widgets,
  locked,
  revealAllowed,
  onReveal,
  awaitingHint,
}: StepStandardSectionsProps) {
  const t = useMessages();
  return (
    <>
      <StepPromptSection
        step={step}
        document={document}
        embedded={embedded}
        learning={learning}
        widgets={widgets}
        locked={locked}
        revealAllowed={revealAllowed}
        onReveal={onReveal}
      />
      <StepAnswerSection step={step} />
      {step.revealed ? (
        <Section title={t('referenceTitle')}>
          <Text measure>{step.reference ?? t('noReferenceProvided')}</Text>
        </Section>
      ) : null}
      {awaitingHint ? (
        <Text variant="caption" muted>
          {t('writeAnswerInComposer')}
        </Text>
      ) : null}
    </>
  );
}

function StepPromptSection({
  step,
  document,
  embedded,
  learning,
  widgets,
  locked,
  revealAllowed,
  onReveal,
}: StepPromptSectionProps) {
  const t = useMessages();
  if (document !== undefined) {
    return (
      <LearningDocumentView
        document={document}
        step={step}
        learning={learning}
        widgets={widgets}
        disabled={locked}
        revealAllowed={revealAllowed}
        onReveal={onReveal === undefined ? undefined : () => onReveal(step.id)}
      />
    );
  }
  if (embedded) return null;
  return (
    <Section title={t('promptSection')}>
      <Text measure>{step.prompt}</Text>
    </Section>
  );
}

export function StudyStepCard({
  step,
  embedded = false,
  hideAssessment = false,
  interactive = true,
  focusHeading = false,
  busy = false,
  disabledReason,
  error,
  notice,
  learning,
  exercise,
  onBegin,
  onReveal,
  onSkip,
  onConfirm,
  onContinue,
  onFinish,
}: StudyStepCardProps) {
  const [actionsOpen, setActionsOpen] = useState(false);
  const t = useMessages();
  const [skipOpen, setSkipOpen] = useState(false);
  const active = interactive && step.readOnly !== true;
  const reason = disabledReason?.trim() ? disabledReason.trim() : null;
  const locked = busy || reason !== null;
  const document = step.tutorRequest?.document;
  const documentStructured = documentIsStructured(document);
  const revealAllowed = showsDocumentReveal(step, active);
  const editableLearning = editableLearningForStep(step, active, learning);
  const stepWidgets = learningWidgetsForStep(step, learning);
  const exerciseActivity = step.exercise;
  const exerciseControls = activeExerciseControls(step, active, exercise);
  const exerciseActive =
    exerciseActivity !== undefined && isActiveExerciseStage(exerciseActivity.stage);
  const showExercise = exerciseActivity !== undefined;
  const showActionRow = !exerciseActive;
  const handlers: StepHandlers = {
    onBegin,
    onReveal,
    onSkip,
    onConfirm,
    onContinue,
    onFinish,
  };
  const visibility = resolveStepVisibility(step, active, handlers, documentStructured);
  const assessment = !showExercise && visibility.assessment && !hideAssessment;
  const finished = visibility.continue || (visibility.finish && !visibility.begin);
  const revealInMenu = visibility.reveal;
  const finishInMenu = visibility.finish && !finished;

  function runMenuAction(action: () => void) {
    setActionsOpen(false);
    action();
  }

  function handleSkipConfirm() {
    setSkipOpen(false);
    if (!locked) onSkip?.(step.id);
  }

  return (
    <View
      role="article"
      accessibilityLabel={t('studyTranscriptLabel', { text: step.title })}
      nativeID={`reply-anchor-${step.id}`}
      testID={`reply-anchor-${step.id}`}
      className="w-full min-w-0 gap-3 rounded-xl border border-border bg-surface1 p-4"
    >
      {showExercise && exerciseActivity !== undefined ? (
        <ExerciseActivityView
          step={step}
          activity={exerciseActivity}
          controls={exerciseControls}
          busy={busy}
          disabledReason={reason}
          focusHeading={focusHeading}
        />
      ) : (
        <>
          <StepHeader step={step} busy={busy} focusHeading={focusHeading} />
          <StepStandardSections
            step={step}
            document={document}
            embedded={embedded}
            learning={editableLearning}
            widgets={stepWidgets}
            locked={locked}
            revealAllowed={revealAllowed}
            onReveal={handlers.onReveal}
            awaitingHint={visibility.awaitingHint}
          />
        </>
      )}
      <StepAlerts error={error} notice={notice} reason={reason} active={active} />
      {assessment ? (
        <AssessmentControls
          key={`${step.id}:${step.revision}`}
          stepId={step.id}
          locked={locked}
          onConfirm={onConfirm}
        />
      ) : null}
      {showActionRow ? (
        <StepActionRow
          step={step}
          busy={busy}
          visibility={visibility}
          locked={locked}
          handlers={handlers}
          onOpenActions={() => setActionsOpen(true)}
        />
      ) : null}

      <AdaptiveModalSheet
        open={actionsOpen}
        title={t('study')}
        onClose={() => setActionsOpen(false)}
      >
        <Stack gap={1}>
          {revealInMenu ? (
            <PressRow
              label={t('revealReference')}
              description={t('revealActionHint')}
              disabled={locked}
              onPress={() => runMenuAction(() => onReveal?.(step.id))}
            />
          ) : null}
          {visibility.skip ? (
            <PressRow
              label={t('skip')}
              description={t('skipActionHint')}
              disabled={locked}
              onPress={() => runMenuAction(() => setSkipOpen(true))}
              testID={`study-card-skip-${step.id}`}
            />
          ) : null}
          {finishInMenu ? (
            <PressRow
              label={t('finish')}
              description={t('finishHint')}
              disabled={busy}
              onPress={() => runMenuAction(() => onFinish?.(step.id))}
            />
          ) : null}
        </Stack>
      </AdaptiveModalSheet>

      <AdaptiveModalSheet
        open={skipOpen}
        title={t('skipTopicTitle')}
        onClose={() => setSkipOpen(false)}
        footer={
          <Inline gap={2}>
            <Button variant="outline" onPress={() => setSkipOpen(false)}>
              {t('keepStudying')}
            </Button>
            <Button onPress={handleSkipConfirm} disabled={locked}>
              {t('skipTopic')}
            </Button>
          </Inline>
        }
      >
        <Text measure>{t('skipMessage')}</Text>
      </AdaptiveModalSheet>
    </View>
  );
}
