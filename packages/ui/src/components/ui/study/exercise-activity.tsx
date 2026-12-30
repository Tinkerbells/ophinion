// New file (not derived from Paseo): in-card adaptive exercise activity rendering, stage controls
// and explicit test submission/review dialogs over the shared learning document view.

import { useState } from 'react';
import { View } from 'react-native';
import { useMessages, type MessageId, type Translate } from '../../../messages';
import type {
  ExerciseActivity,
  ExerciseItem,
  ExerciseRating,
  ExerciseVerdict,
} from '@ophinion/protocol/llm';

import { Button } from '../controls/button';
import { Disclosure } from '../controls/disclosure';
import { Alert, StatusBadge, type StatusBadgeTone } from '../feedback';
import { Inline, Section, Stack, Text } from '../layout';
import { MarkdownRenderer } from '../markdown';
import { AdaptiveModalSheet } from '../overlays';
import {
  EXERCISE_ANSWER_SECTION_TITLE,
  EXERCISE_CANCEL_BODY,
  EXERCISE_CANCEL_LABEL,
  EXERCISE_CANCEL_PRACTICE_CONFIRM_LABEL,
  EXERCISE_CANCEL_PRACTICE_TITLE,
  EXERCISE_CANCEL_TEST_CONFIRM_LABEL,
  EXERCISE_CANCEL_TEST_TITLE,
  EXERCISE_CANCELLED_PRACTICE_COPY,
  EXERCISE_CANCELLED_TEST_COPY,
  EXERCISE_DISMISS_LABEL,
  EXERCISE_DISMISSED_LABEL,
  EXERCISE_DISPUTE_LABEL,
  EXERCISE_EMPTY_COPY,
  EXERCISE_EXPLANATION_SECTION_TITLE,
  EXERCISE_FORMAT_LABELS,
  EXERCISE_GUIDE_LABEL,
  EXERCISE_HINT_LABEL,
  EXERCISE_HINT_SECTION_TITLE,
  EXERCISE_INDEPENDENT_LABEL,
  EXERCISE_KEEP_WORKING_LABEL,
  EXERCISE_KIND_LABELS,
  EXERCISE_MODE_LABELS,
  EXERCISE_NEXT_LABEL,
  EXERCISE_NOTICE_TITLE,
  EXERCISE_ORIGIN_LABELS,
  EXERCISE_PREVIOUS_LABEL,
  EXERCISE_PREVIOUS_WORK_SECTION_TITLE,
  EXERCISE_RATE_CORRECT_LABEL,
  EXERCISE_RATE_INCORRECT_LABEL,
  EXERCISE_RATE_PARTIAL_LABEL,
  EXERCISE_RATING_LABELS,
  EXERCISE_REASONING_HINT_COPY,
  EXERCISE_REASONING_SECTION_TITLE,
  EXERCISE_REFERENCE_SECTION_TITLE,
  EXERCISE_REPEAT_LABEL,
  EXERCISE_RETRY_LABEL,
  EXERCISE_REVEAL_LABEL,
  EXERCISE_REVIEW_ANSWERS_LABEL,
  EXERCISE_SCAFFOLD_ANSWER_SECTION_TITLE,
  EXERCISE_SCAFFOLD_HINT_COPY,
  EXERCISE_SCAFFOLD_SECTION_TITLE,
  EXERCISE_STAGE_LABELS,
  EXERCISE_SUBMIT_ANYWAY_LABEL,
  EXERCISE_SUBMIT_TEST_LABEL,
  EXERCISE_SUBMIT_TEST_TITLE,
  EXERCISE_TEST_WITHHELD_COPY,
  EXERCISE_TRANSFER_LABEL,
  EXERCISE_UNANSWERED_LABEL,
  EXERCISE_VERDICT_LABELS,
  EXERCISE_WORKED_SECTION_TITLE,
  exerciseAnsweredLabel,
  exerciseAssistanceLabel,
  exerciseGapWarning,
  exercisePositionLabel,
  exerciseReasoningProgressLabel,
  exerciseReviewProgressLabel,
  exerciseReviseLabel,
  exerciseSubmitConfirmation,
  exerciseSummaryCountLabel,
} from './copy';
import {
  exerciseAnsweredCount,
  exerciseCanCancel,
  exerciseCanDispute,
  exerciseCanDismiss,
  exerciseCanGuide,
  exerciseCanHint,
  exerciseCanIndependent,
  exerciseCanRate,
  exerciseCanRetry,
  exerciseCanReveal,
  exerciseCanReview,
  exerciseCanReviseReasoning,
  exerciseCanSubmitTest,
  exerciseCanTestNavigate,
  exerciseCanTransfer,
  exerciseCurrentItem,
  exerciseDocumentStep,
  exerciseHelpVisible,
  exerciseItemStatus,
  exercisePreviousItems,
  exerciseReviewProgress,
  exerciseSelectionEditable,
  exerciseSummaryCounts,
  exerciseSummaryPromptLine,
  exerciseUnansweredCount,
  type ExerciseItemStatus,
} from './exercise-logic';
import { LearningDocumentView } from './learning-document';
import type { ExerciseCommand, ExerciseControls, LearningInteraction, StudyStep } from './types';

const VERDICT_TONES: Record<ExerciseVerdict, StatusBadgeTone> = {
  correct: 'success',
  incorrect: 'danger',
  pending: 'warning',
  unavailable: 'warning',
};

const RATING_TONES: Record<ExerciseRating, StatusBadgeTone> = {
  correct: 'success',
  partial: 'warning',
  incorrect: 'danger',
};

function statusLabel(status: ExerciseItemStatus, t: Translate): string {
  return t(status === 'unanswered' ? EXERCISE_UNANSWERED_LABEL : EXERCISE_VERDICT_LABELS[status]);
}

function statusTone(status: ExerciseItemStatus): StatusBadgeTone | undefined {
  return status === 'unanswered' ? undefined : VERDICT_TONES[status];
}

function ExerciseItemHeader({
  item,
  focusHeading = false,
}: {
  readonly item: ExerciseItem;
  readonly focusHeading?: boolean;
}) {
  const t = useMessages();
  return (
    <View className="min-w-0 gap-2">
      <View testID="exercise-item-title">
        <Text variant="sectionTitle" focusOnMount={focusHeading}>
          {item.title}
        </Text>
      </View>
      <Inline gap={2}>
        <StatusBadge label={t(EXERCISE_MODE_LABELS[item.mode])} testID="exercise-item-mode" />
        <StatusBadge label={t(EXERCISE_FORMAT_LABELS[item.format])} testID="exercise-item-format" />
        <StatusBadge label={t(EXERCISE_ORIGIN_LABELS[item.origin])} testID="exercise-origin" />
        {item.repeat ? (
          <StatusBadge label={t(EXERCISE_REPEAT_LABEL)} testID="exercise-repeat" />
        ) : null}
        <StatusBadge
          label={exerciseAssistanceLabel(item.assistance, t)}
          testID="exercise-assistance"
        />
        {item.rating !== undefined ? (
          <StatusBadge
            label={t('ratedLabel', { rating: t(EXERCISE_RATING_LABELS[item.rating]) })}
            tone={RATING_TONES[item.rating]}
            testID="exercise-rating"
          />
        ) : null}
        {item.dismissed === true ? (
          <StatusBadge
            label={t(EXERCISE_DISMISSED_LABEL)}
            tone="warning"
            testID="exercise-dismissed"
          />
        ) : null}
      </Inline>
      {item.source !== undefined && item.source.trim().length > 0 ? (
        <View testID="exercise-source">
          <Text variant="caption" muted>
            {t('sourceLabel', { source: item.source })}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function ExerciseDocument({
  step,
  activity,
  item,
  controls,
  widgets,
  locked,
}: {
  readonly step: StudyStep;
  readonly activity: ExerciseActivity;
  readonly item: ExerciseItem;
  readonly controls?: ExerciseControls;
  readonly widgets?: readonly string[];
  readonly locked: boolean;
}) {
  const documentStep = exerciseDocumentStep(step, item);
  const editable = exerciseSelectionEditable(activity, controls);
  const learning: LearningInteraction | undefined =
    editable && controls !== undefined
      ? {
          stepId: documentStep.id,
          revision: documentStep.revision,
          selection: controls.selection,
          onSelect: controls.onSelect,
          onHint: () => {
            if (activity.kind === 'practice') controls.onMove({ kind: 'hint' });
          },
          widgets: controls.widgets,
          disabled: locked,
        }
      : undefined;
  return (
    <LearningDocumentView
      document={item.document}
      step={documentStep}
      learning={learning}
      widgets={widgets ?? controls?.widgets ?? []}
      disabled={locked || learning === undefined}
      revealAllowed={false}
      hideHints={activity.kind === 'test'}
      hideAnswerPrompt
    />
  );
}

function ExerciseHelp({
  activity,
  item,
}: {
  readonly activity: ExerciseActivity;
  readonly item: ExerciseItem;
}) {
  const help = activity.help?.trim() ?? '';
  const t = useMessages();
  if (help.length === 0 || !exerciseHelpVisible(activity)) return null;
  let title: MessageId = EXERCISE_HINT_SECTION_TITLE;
  if (activity.stage === 'worked') title = EXERCISE_WORKED_SECTION_TITLE;
  else if (activity.stage === 'scaffold') title = EXERCISE_SCAFFOLD_SECTION_TITLE;
  else if (item.assistance === 'revealed') title = EXERCISE_REFERENCE_SECTION_TITLE;
  return (
    <View testID="exercise-help">
      <Section title={t(title)}>
        <MarkdownRenderer
          text={help}
          destinations="https"
          occurrenceKey={`${item.questionId}:${item.questionRevision}:help`}
        />
      </Section>
    </View>
  );
}

function ExerciseScaffoldAnswer({ activity }: { readonly activity: ExerciseActivity }) {
  const t = useMessages();
  const answer = activity.scaffoldAnswer?.trim() ?? '';
  if (activity.kind !== 'practice' || answer.length === 0) return null;
  if (
    activity.stage !== 'scaffold' &&
    activity.stage !== 'answer' &&
    activity.stage !== 'reasoning' &&
    activity.stage !== 'feedback' &&
    activity.stage !== 'finished'
  ) {
    return null;
  }
  return (
    <View testID="exercise-scaffold-answer">
      <Section title={t(EXERCISE_SCAFFOLD_ANSWER_SECTION_TITLE)}>
        <Text measure>{answer}</Text>
      </Section>
    </View>
  );
}

function ExerciseAnswer({
  activity,
  item,
}: {
  readonly activity: ExerciseActivity;
  readonly item: ExerciseItem;
}) {
  const t = useMessages();
  const answer = item.answer?.trim() ?? '';
  if (answer.length === 0) return null;
  if (
    activity.stage !== 'reasoning' &&
    activity.stage !== 'feedback' &&
    activity.stage !== 'review' &&
    activity.stage !== 'finished'
  ) {
    return null;
  }
  return (
    <View testID="exercise-answer">
      <Section title={t(EXERCISE_ANSWER_SECTION_TITLE)}>
        <Text measure>{answer}</Text>
      </Section>
    </View>
  );
}

function ExerciseReasoning({
  activity,
  item,
  controls,
  locked,
}: {
  readonly activity: ExerciseActivity;
  readonly item: ExerciseItem;
  readonly controls?: ExerciseControls;
  readonly locked: boolean;
}) {
  const t = useMessages();
  if (item.reasoning.length === 0) return null;
  const reasoningStage = activity.stage === 'reasoning';
  const submittedReasoning = item.reasons.some((reason) => reason.trim().length > 0);
  const testAnswerWithReasons =
    activity.kind === 'test' && activity.stage === 'answer' && submittedReasoning;
  if (
    !reasoningStage &&
    activity.stage !== 'feedback' &&
    activity.stage !== 'review' &&
    activity.stage !== 'finished' &&
    !testAnswerWithReasons
  ) {
    return null;
  }
  const boundedPart = Math.min(Math.max(activity.part, 0), item.reasoning.length - 1);
  return (
    <View testID="exercise-reasoning">
      <Section title={t(EXERCISE_REASONING_SECTION_TITLE)}>
        <Stack gap={2}>
          {reasoningStage ? (
            <View testID="exercise-reasoning-progress">
              <Text variant="caption" muted>
                {exerciseReasoningProgressLabel(boundedPart, item.reasoning.length, t)}
              </Text>
            </View>
          ) : null}
          {item.reasoning.map((prompt, index) => {
            const submitted = item.reasons[index]?.trim() ?? '';
            const current = reasoningStage && index === activity.part;
            const future = reasoningStage && index > activity.part;
            const canRevise = exerciseCanReviseReasoning(activity, item, index, controls);
            return (
              <View
                key={`${item.questionId}:reasoning:${index}`}
                testID={`exercise-reasoning-${index + 1}`}
                className="min-w-0 gap-1"
              >
                <Text variant="label" muted={future}>{`${index + 1}. ${prompt}`}</Text>
                {submitted.length > 0 ? <Text measure>{submitted}</Text> : null}
                {current ? (
                  <Text variant="caption" muted>
                    {t(EXERCISE_REASONING_HINT_COPY)}
                  </Text>
                ) : null}
                {canRevise && controls !== undefined ? (
                  <Inline gap={2}>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={locked}
                      onPress={() => controls.onMove({ kind: 'revise', part: index })}
                      testID={`exercise-revise-${index}`}
                    >
                      {exerciseReviseLabel(index, t)}
                    </Button>
                  </Inline>
                ) : null}
              </View>
            );
          })}
        </Stack>
      </Section>
    </View>
  );
}

function ExerciseFeedback({ item }: { readonly item: ExerciseItem }) {
  const t = useMessages();
  const feedback = item.feedback;
  if (feedback === undefined) return null;
  const detail = feedback.detail?.trim() ?? '';
  const reference = feedback.reference?.trim() ?? '';
  return (
    <View testID="exercise-feedback" className="min-w-0 gap-2">
      <Inline gap={2}>
        <StatusBadge
          label={t(EXERCISE_VERDICT_LABELS[feedback.verdict])}
          tone={VERDICT_TONES[feedback.verdict]}
          testID="exercise-feedback-verdict"
        />
      </Inline>
      {detail.length > 0 ? (
        <View testID="exercise-feedback-detail">
          <Section title={t(EXERCISE_EXPLANATION_SECTION_TITLE)}>
            <MarkdownRenderer
              text={detail}
              destinations="https"
              occurrenceKey={`${item.questionId}:${item.questionRevision}:detail`}
            />
          </Section>
        </View>
      ) : null}
      {reference.length > 0 ? (
        <View testID="exercise-feedback-reference">
          <Section title={t(EXERCISE_REFERENCE_SECTION_TITLE)}>
            <MarkdownRenderer
              text={reference}
              destinations="https"
              occurrenceKey={`${item.questionId}:${item.questionRevision}:reference`}
            />
          </Section>
        </View>
      ) : null}
    </View>
  );
}

function ExerciseRatingButtons({
  activity,
  item,
  controls,
  locked,
}: {
  readonly activity: ExerciseActivity;
  readonly item: ExerciseItem;
  readonly controls?: ExerciseControls;
  readonly locked: boolean;
}) {
  const t = useMessages();
  if (controls === undefined || !exerciseCanRate(activity, item)) return null;
  return (
    <Inline gap={2}>
      <Button
        variant="outline"
        size="sm"
        disabled={locked}
        onPress={() => controls.onMove({ kind: 'rate', outcome: 'correct' })}
        testID="exercise-rate-correct"
      >
        {t(EXERCISE_RATE_CORRECT_LABEL)}
      </Button>
      <Button
        variant="outline"
        size="sm"
        disabled={locked}
        onPress={() => controls.onMove({ kind: 'rate', outcome: 'partial' })}
        testID="exercise-rate-partial"
      >
        {t(EXERCISE_RATE_PARTIAL_LABEL)}
      </Button>
      <Button
        variant="outline"
        size="sm"
        disabled={locked}
        onPress={() => controls.onMove({ kind: 'rate', outcome: 'incorrect' })}
        testID="exercise-rate-incorrect"
      >
        {t(EXERCISE_RATE_INCORRECT_LABEL)}
      </Button>
    </Inline>
  );
}

interface ExerciseActionButtonProps {
  readonly label: string;
  readonly testID: string;
  readonly variant: 'accent' | 'outline' | 'quiet';
  readonly disabled: boolean;
  readonly onPress: () => void;
}

function ExerciseActionButton({
  label,
  testID,
  variant,
  disabled,
  onPress,
}: ExerciseActionButtonProps) {
  return (
    <Button variant={variant} size="sm" disabled={disabled} onPress={onPress} testID={testID}>
      {label}
    </Button>
  );
}

function ExerciseFeedbackActions({
  activity,
  item,
  controls,
  locked,
  onCancel,
}: {
  readonly activity: ExerciseActivity;
  readonly item: ExerciseItem;
  readonly controls: ExerciseControls;
  readonly locked: boolean;
  readonly onCancel: () => void;
}) {
  const t = useMessages();
  const actions: ExerciseActionButtonProps[] = [];
  if (exerciseCanGuide(activity)) {
    actions.push({
      label: t(EXERCISE_GUIDE_LABEL),
      testID: 'exercise-guide',
      variant: 'accent',
      disabled: locked,
      onPress: () => controls.onMove({ kind: 'guide' }),
    });
  }
  if (exerciseCanIndependent(activity)) {
    actions.push({
      label: t(EXERCISE_INDEPENDENT_LABEL),
      testID: 'exercise-independent',
      variant: 'outline',
      disabled: locked,
      onPress: () => controls.onMove({ kind: 'independent' }),
    });
  }
  if (exerciseCanRetry(activity, item)) {
    actions.push({
      label: t(EXERCISE_RETRY_LABEL),
      testID: 'exercise-retry',
      variant: 'outline',
      disabled: locked,
      onPress: () => controls.onMove({ kind: 'retry' }),
    });
  }
  if (exerciseCanTransfer(activity, item)) {
    actions.push({
      label: t(EXERCISE_TRANSFER_LABEL),
      testID: 'exercise-transfer',
      variant: 'outline',
      disabled: locked,
      onPress: () => controls.onMove({ kind: 'transfer' }),
    });
  }
  if (exerciseCanDispute(activity, item)) {
    actions.push({
      label: t(EXERCISE_DISPUTE_LABEL),
      testID: 'exercise-dispute',
      variant: 'quiet',
      disabled: locked,
      onPress: () => controls.onMove({ kind: 'dispute' }),
    });
  }
  if (exerciseCanDismiss(activity, item)) {
    actions.push({
      label: t(EXERCISE_DISMISS_LABEL),
      testID: 'exercise-dismiss',
      variant: 'quiet',
      disabled: locked,
      onPress: () => controls.onMove({ kind: 'dismiss' }),
    });
  }
  if (exerciseCanCancel(activity)) {
    actions.push({
      label: t(EXERCISE_CANCEL_LABEL),
      testID: 'exercise-cancel',
      variant: 'quiet',
      disabled: locked,
      onPress: onCancel,
    });
  }
  if (actions.length === 0) return null;
  return (
    <Inline gap={2}>
      {actions.map((action) => (
        <ExerciseActionButton key={action.testID} {...action} />
      ))}
    </Inline>
  );
}

function ExerciseHelpActions({
  activity,
  item,
  controls,
  locked,
}: {
  readonly activity: ExerciseActivity;
  readonly item: ExerciseItem;
  readonly controls: ExerciseControls;
  readonly locked: boolean;
}) {
  const t = useMessages();
  const actions: ExerciseActionButtonProps[] = [];
  if (exerciseCanHint(activity, item)) {
    actions.push({
      label: t(EXERCISE_HINT_LABEL),
      testID: 'exercise-hint',
      variant: 'outline',
      disabled: locked,
      onPress: () => controls.onMove({ kind: 'hint' }),
    });
  }
  if (exerciseCanReveal(activity, item)) {
    actions.push({
      label: t(EXERCISE_REVEAL_LABEL),
      testID: 'exercise-reveal',
      variant: 'outline',
      disabled: locked,
      onPress: () => controls.onMove({ kind: 'reveal' }),
    });
  }
  if (actions.length === 0) return null;
  return (
    <Inline gap={2}>
      {actions.map((action) => (
        <ExerciseActionButton key={action.testID} {...action} />
      ))}
    </Inline>
  );
}

function ExerciseActions({
  activity,
  item,
  controls,
  locked,
  onCancel,
}: {
  readonly activity: ExerciseActivity;
  readonly item: ExerciseItem;
  readonly controls?: ExerciseControls;
  readonly locked: boolean;
  readonly onCancel: () => void;
}) {
  if (controls === undefined) return null;
  return (
    <Stack gap={2}>
      <ExerciseFeedbackActions
        activity={activity}
        item={item}
        controls={controls}
        locked={locked}
        onCancel={onCancel}
      />
      <ExerciseHelpActions activity={activity} item={item} controls={controls} locked={locked} />
    </Stack>
  );
}

function ExerciseTestNavigation({
  activity,
  controls,
  locked,
  onSubmit,
}: {
  readonly activity: ExerciseActivity;
  readonly controls: ExerciseControls;
  readonly locked: boolean;
  readonly onSubmit: () => void;
}) {
  const t = useMessages();
  const total = activity.items.length;
  const answered = exerciseAnsweredCount(activity.items);
  return (
    <View className="min-w-0 gap-2">
      <View testID="exercise-test-withheld">
        <Text variant="caption" muted>
          {t(EXERCISE_TEST_WITHHELD_COPY)}
        </Text>
      </View>
      <View testID="exercise-position">
        <Text variant="caption" muted>
          {exercisePositionLabel(activity.index, total, t)}
        </Text>
      </View>
      <View testID="exercise-answered-count">
        <Text variant="caption" muted>
          {exerciseAnsweredLabel(answered, total, t)}
        </Text>
      </View>
      <Inline gap={2}>
        <Button
          variant="outline"
          size="sm"
          disabled={locked || activity.index <= 0}
          onPress={() => controls.onMove({ kind: 'navigate', index: activity.index - 1 })}
          testID="exercise-previous"
        >
          {t(EXERCISE_PREVIOUS_LABEL)}
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={locked || activity.index >= total - 1}
          onPress={() => controls.onMove({ kind: 'navigate', index: activity.index + 1 })}
          testID="exercise-next"
        >
          {t(EXERCISE_NEXT_LABEL)}
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={locked || total === 0}
          onPress={onSubmit}
          testID="exercise-submit-test"
        >
          {t(EXERCISE_SUBMIT_TEST_LABEL)}
        </Button>
      </Inline>
    </View>
  );
}

function ExerciseReviewProgress({ activity }: { readonly activity: ExerciseActivity }) {
  const t = useMessages();
  const progress = exerciseReviewProgress(activity);
  if (progress === null) return null;
  return (
    <View testID="exercise-review-progress">
      <Text variant="caption" muted>
        {exerciseReviewProgressLabel(progress.position, progress.total, t)}
      </Text>
    </View>
  );
}

function ExerciseSummary({
  activity,
  controls,
  locked,
}: {
  readonly activity: ExerciseActivity;
  readonly controls?: ExerciseControls;
  readonly locked: boolean;
}) {
  const t = useMessages();
  const counts = exerciseSummaryCounts(activity.items);
  return (
    <View testID="exercise-summary" className="min-w-0 gap-3">
      <Section title={t(EXERCISE_STAGE_LABELS.summary)}>
        <Stack gap={1}>
          <View testID="exercise-summary-correct">
            <Text>
              {exerciseSummaryCountLabel(t(EXERCISE_VERDICT_LABELS.correct), counts.correct)}
            </Text>
          </View>
          <View testID="exercise-summary-incorrect">
            <Text>
              {exerciseSummaryCountLabel(t(EXERCISE_VERDICT_LABELS.incorrect), counts.incorrect)}
            </Text>
          </View>
          <View testID="exercise-summary-pending">
            <Text>
              {exerciseSummaryCountLabel(t(EXERCISE_VERDICT_LABELS.pending), counts.pending)}
            </Text>
          </View>
          <View testID="exercise-summary-unavailable">
            <Text>
              {exerciseSummaryCountLabel(
                t(EXERCISE_VERDICT_LABELS.unavailable),
                counts.unavailable,
              )}
            </Text>
          </View>
          <View testID="exercise-summary-unanswered">
            <Text>
              {exerciseSummaryCountLabel(t(EXERCISE_UNANSWERED_LABEL), counts.unanswered)}
            </Text>
          </View>
        </Stack>
      </Section>
      <Stack gap={2}>
        {activity.items.map((item, index) => {
          const status = exerciseItemStatus(item);
          const promptLine = exerciseSummaryPromptLine(item);
          return (
            <View
              key={`${item.questionId}:${item.questionRevision}`}
              testID={`exercise-summary-item-${index}`}
              className="min-w-0 gap-1 rounded-md border border-border bg-surface1 p-3"
            >
              <View testID={`exercise-summary-position-${index}`}>
                <Text variant="caption" muted>
                  {exercisePositionLabel(index, activity.items.length, t)}
                </Text>
              </View>
              <Text variant="label">{item.title}</Text>
              {promptLine.length > 0 ? (
                <View testID={`exercise-summary-prompt-${index}`}>
                  <Text variant="caption" muted numberOfLines={1}>
                    {promptLine}
                  </Text>
                </View>
              ) : null}
              <Inline gap={2}>
                <StatusBadge label={statusLabel(status, t)} tone={statusTone(status)} />
                {item.rating !== undefined ? (
                  <StatusBadge
                    label={t('ratedLabel', { rating: t(EXERCISE_RATING_LABELS[item.rating]) })}
                    tone={RATING_TONES[item.rating]}
                  />
                ) : null}
                {item.dismissed === true ? (
                  <StatusBadge label={t(EXERCISE_DISMISSED_LABEL)} tone="warning" />
                ) : null}
              </Inline>
            </View>
          );
        })}
      </Stack>
      {controls !== undefined && exerciseCanReview(activity) ? (
        <Inline gap={2}>
          <Button
            variant="accent"
            disabled={locked}
            onPress={() => controls.onMove({ kind: 'review' })}
            testID="exercise-review"
          >
            {t(EXERCISE_REVIEW_ANSWERS_LABEL)}
          </Button>
        </Inline>
      ) : null}
    </View>
  );
}

function ExercisePreviousWork({
  step,
  activity,
  widgets,
}: {
  readonly step: StudyStep;
  readonly activity: ExerciseActivity;
  readonly widgets: readonly string[];
}) {
  const t = useMessages();
  const [expanded, setExpanded] = useState(false);
  const previous = exercisePreviousItems(activity);
  if (previous.length === 0) return null;
  const finishedActivity: ExerciseActivity = { ...activity, stage: 'finished' };
  return (
    <View testID="exercise-previous-work">
      <Disclosure
        label={t('exercisePreviousToggle', {
          label: t(EXERCISE_PREVIOUS_WORK_SECTION_TITLE),
          count: previous.length,
        })}
        expanded={expanded}
        onToggle={() => setExpanded((value) => !value)}
        testID="exercise-previous-toggle"
      >
        <Stack gap={4}>
          {previous.map((item, index) => (
            <View
              key={`${item.questionId}:${item.questionRevision}`}
              testID={`exercise-previous-item-${index}`}
              className="min-w-0 gap-2"
            >
              <ExerciseItemHeader item={item} />
              <ExerciseDocument
                step={step}
                activity={activity}
                item={item}
                widgets={widgets}
                locked
              />
              <ExerciseAnswer activity={finishedActivity} item={item} />
              <ExerciseReasoning
                activity={finishedActivity}
                item={item}
                controls={undefined}
                locked
              />
              <ExerciseFeedback item={item} />
            </View>
          ))}
        </Stack>
      </Disclosure>
    </View>
  );
}

export interface ExerciseActivityViewProps {
  readonly step: StudyStep;
  readonly activity: ExerciseActivity;
  readonly controls?: ExerciseControls;
  readonly busy?: boolean;
  readonly disabledReason?: string | null;
  readonly focusHeading?: boolean;
}

export function ExerciseActivityView({
  step,
  activity,
  controls,
  busy = false,
  disabledReason,
  focusHeading = false,
}: ExerciseActivityViewProps) {
  const t = useMessages();
  const [dialog, setDialog] = useState<{
    readonly key: string;
    readonly kind: 'cancel' | 'submit';
  } | null>(null);
  const contextKey = `${step.id}:${step.revision}:${activity.stage}:${activity.index}:${activity.part}`;
  const activeDialog = dialog !== null && dialog.key === contextKey ? dialog.kind : null;
  const reason = disabledReason?.trim() ?? '';
  const liveControls =
    activity.stage === 'finished' || activity.stage === 'cancelled' ? undefined : controls;
  const locked = busy || liveControls?.busy === true || reason.length > 0;
  const item = exerciseCurrentItem(activity);
  const total = activity.items.length;
  const unanswered = exerciseUnansweredCount(activity.items);
  const notice = activity.notice?.trim() ?? '';

  function openDialog(kind: 'cancel' | 'submit') {
    setDialog({ key: contextKey, kind });
  }

  function closeDialog() {
    setDialog(null);
  }

  function move(command: ExerciseCommand) {
    if (liveControls === undefined || locked) return;
    liveControls.onMove(command);
  }

  function handleSubmitTest() {
    closeDialog();
    const command: ExerciseCommand =
      unanswered > 0 ? { kind: 'finishTest', acceptGaps: true } : { kind: 'finishTest' };
    move(command);
  }

  function handleCancel() {
    closeDialog();
    move({ kind: 'cancel' });
  }

  function renderBody() {
    if (activity.stage === 'cancelled') {
      const readOnlyActivity: ExerciseActivity = { ...activity, stage: 'finished' };
      return (
        <>
          <View testID="exercise-cancelled">
            <Text variant="body" measure>
              {t(
                activity.kind === 'test'
                  ? EXERCISE_CANCELLED_TEST_COPY
                  : EXERCISE_CANCELLED_PRACTICE_COPY,
              )}
            </Text>
          </View>
          {item === undefined ? null : (
            <View className="min-w-0 gap-3">
              <ExerciseItemHeader item={item} focusHeading={focusHeading} />
              <ExerciseDocument
                step={step}
                activity={activity}
                item={item}
                widgets={liveControls?.widgets ?? []}
                locked
              />
              <ExerciseAnswer activity={readOnlyActivity} item={item} />
              <ExerciseReasoning
                activity={readOnlyActivity}
                item={item}
                controls={undefined}
                locked
              />
            </View>
          )}
        </>
      );
    }
    const summaryOnly =
      activity.stage === 'summary' || (activity.stage === 'finished' && activity.kind === 'test');
    if (summaryOnly) {
      return <ExerciseSummary activity={activity} controls={liveControls} locked={locked} />;
    }
    if (item === undefined) {
      return (
        <View testID="exercise-empty">
          <Text variant="body" measure>
            {t(EXERCISE_EMPTY_COPY)}
          </Text>
        </View>
      );
    }
    return (
      <>
        {activity.kind === 'practice' ? (
          <ExercisePreviousWork
            step={step}
            activity={activity}
            widgets={liveControls?.widgets ?? []}
          />
        ) : null}
        <View className="min-w-0 gap-3">
          <ExerciseItemHeader item={item} focusHeading={focusHeading} />
          {activity.stage === 'review' ? <ExerciseReviewProgress activity={activity} /> : null}
          <ExerciseHelp activity={activity} item={item} />
          <ExerciseScaffoldAnswer activity={activity} />
          <ExerciseDocument
            step={step}
            activity={activity}
            item={item}
            controls={liveControls}
            locked={locked}
          />
          {activity.kind === 'test' &&
          exerciseCanTestNavigate(activity) &&
          exerciseCanSubmitTest(activity) &&
          liveControls !== undefined ? (
            <ExerciseTestNavigation
              activity={activity}
              controls={liveControls}
              locked={locked}
              onSubmit={() => openDialog('submit')}
            />
          ) : null}
          {activity.stage === 'scaffold' ? (
            <View testID="exercise-scaffold-hint">
              <Text variant="caption" muted>
                {t(EXERCISE_SCAFFOLD_HINT_COPY)}
              </Text>
            </View>
          ) : null}
          <ExerciseAnswer activity={activity} item={item} />
          <ExerciseReasoning
            activity={activity}
            item={item}
            controls={liveControls}
            locked={locked}
          />
          {activity.stage === 'feedback' ||
          activity.stage === 'review' ||
          activity.stage === 'finished' ? (
            <ExerciseFeedback item={item} />
          ) : null}
          <ExerciseRatingButtons
            activity={activity}
            item={item}
            controls={liveControls}
            locked={locked}
          />
          <ExerciseActions
            activity={activity}
            item={item}
            controls={liveControls}
            locked={locked}
            onCancel={() => openDialog('cancel')}
          />
        </View>
      </>
    );
  }

  return (
    <View testID="exercise-activity" className="min-w-0 gap-3">
      <Inline gap={2}>
        <StatusBadge label={t(EXERCISE_KIND_LABELS[activity.kind])} testID="exercise-kind" />
        <StatusBadge label={t(EXERCISE_STAGE_LABELS[activity.stage])} testID="exercise-stage" />
        {step.readOnly === true ? <StatusBadge label={t('readOnlySnapshot')} /> : null}
        {busy || liveControls?.busy === true ? (
          <StatusBadge label={t('saving')} tone="warning" />
        ) : null}
      </Inline>
      {notice.length > 0 ? (
        <View testID="exercise-notice">
          <Alert title={t(EXERCISE_NOTICE_TITLE)} message={notice} />
        </View>
      ) : null}
      {renderBody()}

      <AdaptiveModalSheet
        open={activeDialog === 'submit'}
        title={t(EXERCISE_SUBMIT_TEST_TITLE)}
        onClose={closeDialog}
        footer={
          <Inline gap={2}>
            <Button variant="outline" onPress={closeDialog}>
              {t(EXERCISE_KEEP_WORKING_LABEL)}
            </Button>
            <Button disabled={locked} onPress={handleSubmitTest} testID="exercise-submit-confirm">
              {t(unanswered > 0 ? EXERCISE_SUBMIT_ANYWAY_LABEL : EXERCISE_SUBMIT_TEST_LABEL)}
            </Button>
          </Inline>
        }
      >
        <Text measure>
          {unanswered > 0
            ? exerciseGapWarning(unanswered, t)
            : exerciseSubmitConfirmation(total, t)}
        </Text>
      </AdaptiveModalSheet>

      <AdaptiveModalSheet
        open={activeDialog === 'cancel'}
        title={t(
          activity.kind === 'test' ? EXERCISE_CANCEL_TEST_TITLE : EXERCISE_CANCEL_PRACTICE_TITLE,
        )}
        onClose={closeDialog}
        footer={
          <Inline gap={2}>
            <Button variant="outline" onPress={closeDialog}>
              {t(EXERCISE_KEEP_WORKING_LABEL)}
            </Button>
            <Button disabled={locked} onPress={handleCancel} testID="exercise-cancel-confirm">
              {t(
                activity.kind === 'test'
                  ? EXERCISE_CANCEL_TEST_CONFIRM_LABEL
                  : EXERCISE_CANCEL_PRACTICE_CONFIRM_LABEL,
              )}
            </Button>
          </Inline>
        }
      >
        <Text measure>{t(EXERCISE_CANCEL_BODY)}</Text>
      </AdaptiveModalSheet>
    </View>
  );
}
