// New file (not derived from Paseo): trusted tutor assessment suggestion with learner-controlled
// override and dismissal. Only explicit confirmation of a named rating records evidence.

import { useEffect, useRef, useState } from 'react';
import { View } from 'react-native';

import { useMessages, type Translate } from '../../../messages';
import { Button } from '../controls/button';
import {
  SegmentedControl,
  type SegmentedControlHandle,
  type SegmentedControlOption,
} from '../controls/selection';
import { Alert, StatusBadge } from '../feedback';
import { Inline, Section, Stack, Text } from '../layout';
import { focusTarget } from '../layout/focus-target';
import type { StudyOutcome } from '../study/types';
import {
  ASSESSMENT_SUGGESTION_NOTE,
  OUTDATED_SUGGESTION_MESSAGE,
  OUTDATED_SUGGESTION_TITLE,
  TUTOR_OUTCOME_LABELS,
  TUTOR_OUTCOME_TONES,
} from './copy';
import type { TutorActiveStep, TutorAssessmentCardProps } from './types';

const OUTCOME_VALUES: readonly StudyOutcome[] = ['correct', 'partial', 'incorrect'];

function suggestionIsOutdated(
  activeStep: TutorActiveStep | null | undefined,
  stepId: string,
  revision: number,
): boolean {
  if (activeStep === undefined) return false;
  if (activeStep === null) return true;
  return activeStep.id !== stepId || activeStep.revision !== revision;
}

function confirmLabel(outcome: StudyOutcome, t: Translate): string {
  return t('confirmOutcome', { outcome: t(TUTOR_OUTCOME_LABELS[outcome]).toLowerCase() });
}

interface AssessmentActionsProps {
  readonly messageId: string;
  readonly stepId: string;
  readonly revision: number;
  readonly suggested: StudyOutcome;
  readonly locked: boolean;
  readonly outdated: boolean;
  readonly onConfirm?: TutorAssessmentCardProps['onConfirm'];
  readonly onDismiss?: () => void;
}

/** Replaces the acceptance row during correction, keeping dismissal available. */
function AssessmentActions({
  messageId,
  stepId,
  revision,
  suggested,
  locked,
  outdated,
  onConfirm,
  onDismiss,
}: AssessmentActionsProps) {
  const t = useMessages();
  const outcomeOptions: readonly SegmentedControlOption<StudyOutcome>[] = OUTCOME_VALUES.map(
    (value) => ({ label: t(TUTOR_OUTCOME_LABELS[value]), value }),
  );
  const [changing, setChanging] = useState(false);
  const [selected, setSelected] = useState<StudyOutcome>(suggested);
  const segmentedRef = useRef<SegmentedControlHandle>(null);
  const changeRef = useRef<View>(null);
  const restoreChangeFocusRef = useRef(false);

  useEffect(() => {
    if (!outdated) return;
    setChanging(false);
    setSelected(suggested);
  }, [outdated, suggested]);

  useEffect(() => {
    if (!changing || outdated) return;
    const frame = requestAnimationFrame(() => segmentedRef.current?.focusSelectedOption());
    return () => cancelAnimationFrame(frame);
  }, [changing, outdated]);

  useEffect(() => {
    if (changing || outdated) return;
    if (!restoreChangeFocusRef.current) return;
    const frame = requestAnimationFrame(() => {
      restoreChangeFocusRef.current = false;
      focusTarget(changeRef.current);
    });
    return () => cancelAnimationFrame(frame);
  }, [changing, outdated]);

  function confirm(outcome: StudyOutcome) {
    if (locked) return;
    onConfirm?.({ messageId, stepId, revision, outcome });
  }

  function openCorrection() {
    if (locked || outdated || onConfirm === undefined) return;
    setSelected(suggested);
    setChanging(true);
  }

  function cancelChange() {
    if (locked) return;
    restoreChangeFocusRef.current = true;
    setSelected(suggested);
    setChanging(false);
  }

  if (outdated || onConfirm === undefined) {
    if (onDismiss === undefined) return null;
    return (
      <Inline gap={2}>
        <Button variant="quiet" onPress={onDismiss}>
          {t('dismissAction')}
        </Button>
      </Inline>
    );
  }

  return (
    <Stack gap={3}>
      {changing ? (
        <>
          <SegmentedControl
            ref={segmentedRef}
            label={t('chooseOutcome')}
            options={outcomeOptions}
            value={selected}
            onChange={setSelected}
            disabled={locked}
          />
          <Inline gap={2}>
            <Button variant="accent" onPress={() => confirm(selected)} disabled={locked}>
              {confirmLabel(selected, t)}
            </Button>
            <Button variant="quiet" onPress={cancelChange} disabled={locked}>
              {t('cancel')}
            </Button>
            {onDismiss !== undefined ? (
              <Button variant="quiet" onPress={onDismiss}>
                {t('dismissAction')}
              </Button>
            ) : null}
          </Inline>
        </>
      ) : (
        <Inline gap={2}>
          <Button variant="accent" onPress={() => confirm(suggested)} disabled={locked}>
            {confirmLabel(suggested, t)}
          </Button>
          <Button ref={changeRef} variant="outline" onPress={openCorrection} disabled={locked}>
            {t('changeAction')}
          </Button>
          {onDismiss !== undefined ? (
            <Button variant="quiet" onPress={onDismiss}>
              {t('dismissAction')}
            </Button>
          ) : null}
        </Inline>
      )}
    </Stack>
  );
}

function SuggestionHeader({
  outcome,
  assisted,
  outdated,
  busy,
}: {
  readonly outcome: StudyOutcome;
  readonly assisted: boolean;
  readonly outdated: boolean;
  readonly busy: boolean;
}) {
  const t = useMessages();
  return (
    <Stack gap={2}>
      <Text variant="title">{t('tutorAssessmentTitle')}</Text>
      <Inline gap={2}>
        <StatusBadge
          label={t('suggestedOutcome', { outcome: t(TUTOR_OUTCOME_LABELS[outcome]) })}
          tone={TUTOR_OUTCOME_TONES[outcome]}
        />
        {assisted ? <StatusBadge label={t('withAssistance')} tone="warning" /> : null}
        {outdated ? <StatusBadge label={t('outdatedBadge')} tone="warning" /> : null}
        {busy ? <StatusBadge label={t('saving')} tone="warning" /> : null}
      </Inline>
    </Stack>
  );
}

function SuggestionDetails({
  rationale,
  misconception,
}: {
  readonly rationale: string;
  readonly misconception?: string;
}) {
  const t = useMessages();
  const rationaleText = rationale.trim();
  const misconceptionText = misconception?.trim() ?? '';
  return (
    <>
      <Section title={t('rationaleSection')}>
        <Text measure>{rationaleText.length > 0 ? rationaleText : t('noRationale')}</Text>
      </Section>
      {misconceptionText.length > 0 ? (
        <Section title={t('misconceptionSection')}>
          <Text measure>{misconceptionText}</Text>
        </Section>
      ) : null}
    </>
  );
}

export function TutorAssessmentCard({
  messageId,
  effect,
  activeStep,
  busy = false,
  disabledReason,
  error,
  notice,
  onConfirm,
  onDismiss,
}: TutorAssessmentCardProps) {
  const t = useMessages();
  const cardKey = `${messageId}:${effect.stepId}:${effect.revision}:${effect.outcome}`;
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  if (dismissedKey === cardKey) return null;
  const outdated = suggestionIsOutdated(activeStep, effect.stepId, effect.revision);
  const reason = disabledReason?.trim() ? disabledReason.trim() : null;
  const locked = busy || reason !== null || outdated;

  function dismiss() {
    setDismissedKey(cardKey);
    onDismiss?.();
  }

  return (
    <View
      role="article"
      accessibilityLabel={t('tutorAssessmentTitle')}
      className="w-full min-w-0 gap-3 rounded-xl border border-border bg-surface1 p-4"
    >
      <SuggestionHeader
        outcome={effect.outcome}
        assisted={effect.assisted}
        outdated={outdated}
        busy={busy}
      />
      <SuggestionDetails rationale={effect.rationale} misconception={effect.misconception} />
      <Text variant="caption" muted>
        {t(ASSESSMENT_SUGGESTION_NOTE)}
      </Text>
      {error ? <Alert title={error.title} message={error.message} /> : null}
      {notice ? <Alert title={notice.title} message={notice.message} /> : null}
      {outdated ? (
        <Alert title={t(OUTDATED_SUGGESTION_TITLE)} message={t(OUTDATED_SUGGESTION_MESSAGE)} />
      ) : null}
      {reason !== null ? (
        <Text variant="caption" muted>
          {reason}
        </Text>
      ) : null}
      <AssessmentActions
        key={cardKey}
        messageId={messageId}
        stepId={effect.stepId}
        revision={effect.revision}
        suggested={effect.outcome}
        locked={locked}
        outdated={outdated}
        onConfirm={onConfirm}
        onDismiss={dismiss}
      />
    </View>
  );
}
