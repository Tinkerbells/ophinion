// New file (not derived from Paseo): chat-first study home, actions, first concept, empty/blocked
// notices and placement concept picker composed from shared design-system primitives.

import { useState, type ReactNode } from 'react';
import { View } from 'react-native';
import { localizeMessage, useMessages } from '../../../messages';

import { Button } from '../controls/button';
import { Field } from '../controls/field';
import { PressRow } from '../controls/row';
import { Alert, LoadingState, StatusBadge } from '../feedback';
import { Inline, Section, Stack, Text } from '../layout';
import { AdaptiveModalSheet } from '../overlays';
import {
  EMPTY_NOTICE_COPY,
  STUDY_MASTERY_MESSAGES,
  STUDY_REASON_MESSAGES,
  studyReasonTone,
} from './copy';
import type {
  StudyActionBarProps,
  StudyEmptyNoticeProps,
  StudyFirstConceptFormProps,
  StudyHomePanelProps,
  StudyHomeRecommendation,
  StudyHomeResume,
  StudyNotice,
  StudyPlacementConcept,
  StudyPlacementPickerProps,
} from './types';

interface PrimaryAction {
  readonly label: 'Continue' | 'Start';
  readonly onPress: () => void;
}

function resolvePrimaryAction(
  hasResume: boolean,
  startLabel: 'Start' | 'Continue',
  onStart: (() => void) | undefined,
  onContinue: (() => void) | undefined,
): PrimaryAction | null {
  if (hasResume && onContinue !== undefined) return { label: 'Continue', onPress: onContinue };
  if (onStart !== undefined) return { label: startLabel, onPress: onStart };
  return null;
}

export function StudyActionBar({
  hasResume = false,
  startLabel = 'Start',
  onStart,
  onContinue,
  onNext,
  onReview,
  onCheckLevel,
  busy = false,
  disabled = false,
  disabledReason,
}: StudyActionBarProps) {
  const t = useMessages();
  const reason = disabledReason?.trim() ? disabledReason.trim() : null;
  const locked = busy || disabled || reason !== null;
  const primary = resolvePrimaryAction(hasResume, startLabel, onStart, onContinue);
  return (
    <View className="w-full min-w-0">
      <Stack gap={2}>
        <Inline gap={2}>
          {primary !== null ? (
            <Button onPress={primary.onPress} busy={busy} disabled={locked}>
              {t(primary.label === 'Continue' ? 'continue' : 'startAction')}
            </Button>
          ) : null}
          {onNext !== undefined ? (
            <Button variant="outline" onPress={onNext} disabled={locked}>
              {t('next')}
            </Button>
          ) : null}
          {onReview !== undefined ? (
            <Button variant="outline" onPress={onReview} disabled={locked}>
              {t('review')}
            </Button>
          ) : null}
          {onCheckLevel !== undefined ? (
            <Button variant="outline" onPress={onCheckLevel} disabled={locked}>
              {t('level')}
            </Button>
          ) : null}
        </Inline>
        {reason !== null ? (
          <Text variant="caption" muted>
            {localizeMessage(reason, t)}
          </Text>
        ) : null}
      </Stack>
    </View>
  );
}

function EmptyNoticeActions({
  onRefresh,
  refreshing,
  onStart,
  onFinish,
  disabled,
}: Pick<StudyEmptyNoticeProps, 'onRefresh' | 'refreshing' | 'onStart' | 'onFinish' | 'disabled'>) {
  const t = useMessages();
  if (onRefresh === undefined && onFinish === undefined && onStart === undefined) return null;
  const locked = disabled === true || refreshing === true;
  return (
    <Inline gap={2}>
      {onRefresh !== undefined ? (
        <Button
          variant="accent"
          onPress={onRefresh}
          busy={refreshing}
          disabled={disabled === true || refreshing === true}
        >
          {t('refreshAction')}
        </Button>
      ) : null}
      {onStart !== undefined ? (
        <Button variant="outline" onPress={onStart} disabled={locked}>
          {t('startAction')}
        </Button>
      ) : null}
      {onFinish !== undefined ? (
        <Button variant="outline" onPress={onFinish} disabled={locked}>
          {t('finish')}
        </Button>
      ) : null}
    </Inline>
  );
}

export function StudyEmptyNotice({
  reason,
  nextReviewAt,
  unmetPrerequisites,
  onRefresh,
  refreshing = false,
  onFinish,
  onStart,
  disabled = false,
}: StudyEmptyNoticeProps) {
  const t = useMessages();
  const copy = EMPTY_NOTICE_COPY[reason];
  const prerequisites = (unmetPrerequisites ?? []).filter((item) => item.trim().length > 0);
  const nextReview = nextReviewAt?.trim() ? nextReviewAt.trim() : null;
  return (
    <Stack gap={3}>
      <Text variant="title">{t(copy.title)}</Text>
      <Text muted measure>
        {t(copy.message)}
      </Text>
      {nextReview !== null ? (
        <Text variant="label">{t('nextReview', { date: nextReview })}</Text>
      ) : null}
      {prerequisites.length > 0 ? (
        <Text variant="label">{t('unmetPrerequisites', { list: prerequisites.join(', ') })}</Text>
      ) : null}
      <EmptyNoticeActions
        onRefresh={onRefresh}
        refreshing={refreshing}
        onStart={onStart}
        onFinish={onFinish}
        disabled={disabled}
      />
    </Stack>
  );
}

function FirstConceptBadges({
  refreshing,
  confirmed,
  refreshFailed,
}: {
  readonly refreshing: boolean;
  readonly confirmed: boolean;
  readonly refreshFailed: boolean;
}) {
  const t = useMessages();
  return (
    <Inline gap={2}>
      {refreshing ? <StatusBadge label={t('refreshingPlan')} tone="warning" /> : null}
      {confirmed ? <StatusBadge label={t('confirmedInPlan')} tone="success" /> : null}
      {!confirmed && !refreshing && refreshFailed ? (
        <StatusBadge label={t('awaitingPlanConfirmation')} tone="warning" />
      ) : null}
    </Inline>
  );
}

function FirstConceptRefreshFailure({
  message,
  refreshing,
  onRetryRefresh,
}: {
  readonly message: string | null;
  readonly refreshing: boolean;
  readonly onRetryRefresh?: () => void;
}) {
  const t = useMessages();
  if (message === null) return null;
  return (
    <Stack gap={2}>
      <Alert title={t('conceptSavedPlanNotRefreshed')} message={message} />
      {onRetryRefresh !== undefined ? (
        <Inline gap={2}>
          <Button variant="accent" onPress={onRetryRefresh} busy={refreshing} disabled={refreshing}>
            {t('retryRefresh')}
          </Button>
        </Inline>
      ) : null}
    </Stack>
  );
}

interface FirstConceptSavedProps {
  readonly title: string;
  readonly reference: string;
  readonly refreshing: boolean;
  readonly confirmed: boolean;
  readonly refreshError: string | null;
  readonly onRetryRefresh?: () => void;
}

function FirstConceptSaved({
  title,
  reference,
  refreshing,
  confirmed,
  refreshError,
  onRetryRefresh,
}: FirstConceptSavedProps) {
  const t = useMessages();
  return (
    <Stack gap={3}>
      <FirstConceptBadges
        refreshing={refreshing}
        confirmed={confirmed}
        refreshFailed={refreshError !== null}
      />
      <Section title={t('conceptTitleLabel')}>
        <Text measure>{title.trim().length > 0 ? title : t('noTitleEntered')}</Text>
      </Section>
      <Section title={t('referenceOptional')}>
        <Text measure>{reference.trim().length > 0 ? reference : t('noReferenceProvided')}</Text>
      </Section>
      {confirmed ? (
        <Text muted measure>
          {t('conceptConfirmedInPlan')}
        </Text>
      ) : null}
      <FirstConceptRefreshFailure
        message={refreshError}
        refreshing={refreshing}
        onRetryRefresh={onRetryRefresh}
      />
    </Stack>
  );
}

function FirstConceptFields({
  title,
  reference,
  onTitleChange,
  onReferenceChange,
  onSubmit,
  busy,
  locked,
  titleError,
  referenceError,
  error,
}: {
  readonly title: string;
  readonly reference: string;
  readonly onTitleChange: (value: string) => void;
  readonly onReferenceChange: (value: string) => void;
  readonly onSubmit: () => void;
  readonly busy: boolean;
  readonly locked: boolean;
  readonly titleError?: string | null;
  readonly referenceError?: string | null;
  readonly error?: string | null;
}) {
  const t = useMessages();
  return (
    <Stack gap={3}>
      <Text muted measure>
        {t('referenceOptionalHelp')}
      </Text>
      {error ? <Alert title={t('conceptNotSaved')} message={error} /> : null}
      <Field
        label={t('conceptTitleLabel')}
        value={title}
        onChangeText={onTitleChange}
        error={titleError}
        editable={!locked}
        placeholder={t('conceptTitlePlaceholder')}
      />
      <Field
        label={t('referenceOptional')}
        multiline
        value={reference}
        onChangeText={onReferenceChange}
        error={referenceError}
        editable={!locked}
        placeholder={t('referencePlaceholder')}
      />
      <Inline gap={2}>
        <Button onPress={onSubmit} busy={busy} disabled={locked}>
          {t('saveConcept')}
        </Button>
      </Inline>
    </Stack>
  );
}

export function StudyFirstConceptForm({
  title,
  reference,
  onTitleChange,
  onReferenceChange,
  onSubmit,
  busy = false,
  disabled = false,
  disabledReason,
  titleError,
  referenceError,
  error,
  saved = false,
  confirmed = false,
  refreshing = false,
  refreshError,
  onRetryRefresh,
}: StudyFirstConceptFormProps) {
  const t = useMessages();
  const locked = disabled || busy;
  const reason = disabledReason?.trim() ? disabledReason.trim() : null;
  const refreshMessage = refreshError?.trim() ? refreshError : null;
  return (
    <Stack gap={4}>
      <Text variant="title">{saved ? t('conceptSaved') : t('createFirstConcept')}</Text>
      {saved ? (
        <FirstConceptSaved
          title={title}
          reference={reference}
          refreshing={refreshing}
          confirmed={confirmed}
          refreshError={refreshMessage}
          onRetryRefresh={onRetryRefresh}
        />
      ) : (
        <FirstConceptFields
          title={title}
          reference={reference}
          onTitleChange={onTitleChange}
          onReferenceChange={onReferenceChange}
          onSubmit={onSubmit}
          busy={busy}
          locked={locked}
          titleError={titleError}
          referenceError={referenceError}
          error={error}
        />
      )}
      {reason !== null ? (
        <Text variant="caption" muted>
          {localizeMessage(reason, t)}
        </Text>
      ) : null}
    </Stack>
  );
}

interface PlacementGroup {
  readonly topic: string;
  readonly concepts: StudyPlacementConcept[];
}

function groupPlacementConcepts(
  concepts: readonly StudyPlacementConcept[],
): readonly PlacementGroup[] {
  const groups: PlacementGroup[] = [];
  for (const concept of concepts) {
    const existing = groups.find((group) => group.topic === concept.topic);
    if (existing) existing.concepts.push(concept);
    else groups.push({ topic: concept.topic, concepts: [concept] });
  }
  return groups;
}

interface PlacementHeaderProps {
  readonly focusHeading: boolean;
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly refreshing: boolean;
  readonly loading: boolean;
  readonly disabledReason: string | null;
  readonly onRefresh?: () => void;
  readonly onCancel?: () => void;
}

function PlacementHeader({
  focusHeading,
  busy,
  disabled,
  refreshing,
  loading,
  disabledReason,
  onRefresh,
  onCancel,
}: PlacementHeaderProps) {
  const t = useMessages();
  const locked = disabled || busy;
  const refreshLocked = refreshing || loading || locked;
  return (
    <Stack gap={2}>
      <Text variant="title" focusOnMount={focusHeading}>
        {t('chooseConceptDiagnose')}
      </Text>
      <Text muted measure>
        {t('placementHelp')}
      </Text>
      <Inline gap={2}>
        {onRefresh !== undefined ? (
          <Button
            size="sm"
            variant="outline"
            onPress={onRefresh}
            busy={refreshing}
            disabled={refreshLocked}
          >
            {t('refreshAction')}
          </Button>
        ) : null}
        {onCancel !== undefined ? (
          <Button size="sm" variant="quiet" onPress={onCancel} disabled={locked}>
            {t('cancel')}
          </Button>
        ) : null}
      </Inline>
      {busy ? (
        <Inline gap={2}>
          <StatusBadge label={t('startingDiagnostic')} tone="warning" />
        </Inline>
      ) : null}
      {disabledReason !== null ? (
        <Text variant="caption" muted>
          {localizeMessage(disabledReason, t)}
        </Text>
      ) : null}
    </Stack>
  );
}

interface PlacementAlertsProps {
  readonly error: StudyNotice | null;
  readonly refreshError: string | null;
  readonly refreshing: boolean;
  readonly onRefresh?: () => void;
}

function PlacementAlerts({ error, refreshError, refreshing, onRefresh }: PlacementAlertsProps) {
  const t = useMessages();
  if (error === null && refreshError === null) return null;
  return (
    <Stack gap={2}>
      {error !== null ? <Alert title={error.title} message={error.message} /> : null}
      {refreshError !== null ? (
        <Alert title={t('conceptsCouldNotRefresh')} message={refreshError} />
      ) : null}
      {onRefresh !== undefined ? (
        <Inline gap={2}>
          <Button variant="outline" onPress={onRefresh} busy={refreshing} disabled={refreshing}>
            {t('retryRefresh')}
          </Button>
        </Inline>
      ) : null}
    </Stack>
  );
}

interface PlacementGroupsProps {
  readonly groups: readonly PlacementGroup[];
  readonly selectedId?: string | null;
  readonly rowLocked: boolean;
  readonly busyConceptId?: string | null;
  readonly onSelect: (conceptId: string) => void;
}

function PlacementGroups({
  groups,
  selectedId,
  rowLocked,
  busyConceptId,
  onSelect,
}: PlacementGroupsProps) {
  const t = useMessages();
  return (
    <>
      {groups.map((group) => (
        <Section key={group.topic} title={group.topic}>
          <Stack gap={0}>
            {group.concepts.map((concept) => {
              const mastery = t(STUDY_MASTERY_MESSAGES[concept.mastery]);
              const rowBusy = busyConceptId === concept.id;
              return (
                <PressRow
                  key={concept.id}
                  wrap
                  label={`${concept.title} — ${mastery}`}
                  description={t('topicLabel', { topic: concept.topic })}
                  selected={selectedId === concept.id}
                  disabled={rowLocked || rowBusy}
                  onPress={() => onSelect(concept.id)}
                />
              );
            })}
          </Stack>
        </Section>
      ))}
    </>
  );
}

function PlacementEmpty({ emptyContent }: { readonly emptyContent?: ReactNode }) {
  const t = useMessages();
  if (emptyContent !== undefined) return <>{emptyContent}</>;
  return (
    <Stack gap={2}>
      <Text variant="title">{t('noConceptsToPlace')}</Text>
      <Text muted measure>
        {t('placementEmptyHelp')}
      </Text>
    </Stack>
  );
}

interface PlacementBodyProps {
  readonly loading: boolean;
  readonly error: StudyNotice | null;
  readonly refreshError: string | null;
  readonly refreshing: boolean;
  readonly onRefresh?: () => void;
  readonly groups: readonly PlacementGroup[];
  readonly emptyContent?: ReactNode;
  readonly selectedId?: string | null;
  readonly rowLocked: boolean;
  readonly busyConceptId?: string | null;
  readonly onSelect: (conceptId: string) => void;
}

function PlacementBody({
  loading,
  error,
  refreshError,
  refreshing,
  onRefresh,
  groups,
  emptyContent,
  selectedId,
  rowLocked,
  busyConceptId,
  onSelect,
}: PlacementBodyProps) {
  const t = useMessages();
  if (loading) {
    return (
      <View style={{ minHeight: 160 }}>
        <LoadingState label={t('loadingConcepts')} />
      </View>
    );
  }
  return (
    <Stack gap={4}>
      <PlacementAlerts
        error={error}
        refreshError={refreshError}
        refreshing={refreshing}
        onRefresh={onRefresh}
      />
      {groups.length === 0 ? (
        <PlacementEmpty emptyContent={emptyContent} />
      ) : (
        <PlacementGroups
          groups={groups}
          selectedId={selectedId}
          rowLocked={rowLocked}
          busyConceptId={busyConceptId}
          onSelect={onSelect}
        />
      )}
    </Stack>
  );
}

export function StudyPlacementPicker({
  concepts,
  selectedId,
  focusHeading = false,
  onSelect,
  busy = false,
  busyConceptId,
  disabled = false,
  disabledReason,
  loading = false,
  error,
  refreshing = false,
  refreshError,
  onRefresh,
  onCancel,
  emptyContent,
}: StudyPlacementPickerProps) {
  const reason = disabledReason?.trim() ? disabledReason.trim() : null;
  const locked = disabled || busy;
  const groups = groupPlacementConcepts(concepts);
  const refreshMessage = refreshError?.trim() ? refreshError : null;
  const rowLocked = locked || refreshing || loading;
  const errorNotice = error ?? null;
  return (
    <View className="w-full min-w-0 rounded-xl border border-border bg-surface1 p-4">
      <Stack gap={4}>
        <PlacementHeader
          focusHeading={focusHeading}
          busy={busy}
          disabled={disabled}
          refreshing={refreshing}
          loading={loading}
          disabledReason={reason}
          onRefresh={onRefresh}
          onCancel={onCancel}
        />
        <PlacementBody
          loading={loading}
          error={errorNotice}
          refreshError={refreshMessage}
          refreshing={refreshing}
          onRefresh={onRefresh}
          groups={groups}
          emptyContent={emptyContent}
          selectedId={selectedId}
          rowLocked={rowLocked}
          busyConceptId={busyConceptId}
          onSelect={onSelect}
        />
      </Stack>
    </View>
  );
}

function HomeErrorNotice({
  error,
  onRefresh,
  refreshing,
}: {
  readonly error: StudyNotice | null;
  readonly onRefresh?: () => void;
  readonly refreshing: boolean;
}) {
  const t = useMessages();
  if (error === null) return null;
  return (
    <Stack gap={2}>
      <Alert title={error.title} message={error.message} />
      {onRefresh !== undefined ? (
        <Inline gap={2}>
          <Button variant="outline" onPress={onRefresh} busy={refreshing} disabled={refreshing}>
            {t('retryRefresh')}
          </Button>
        </Inline>
      ) : null}
    </Stack>
  );
}

function HomeStaleNotice({
  stale,
  onRefresh,
  refreshing,
}: {
  readonly stale: boolean;
  readonly onRefresh?: () => void;
  readonly refreshing: boolean;
}) {
  const t = useMessages();
  if (!stale) return null;
  return (
    <Stack gap={2}>
      <Alert title={t('disconnected')} message={t('disconnectedStudyMessage')} />
      {onRefresh !== undefined ? (
        <Inline gap={2}>
          <Button variant="outline" onPress={onRefresh} busy={refreshing} disabled={refreshing}>
            {t('refreshAction')}
          </Button>
        </Inline>
      ) : null}
    </Stack>
  );
}

function HomeResumeBlock({ resume }: { readonly resume: StudyHomeResume | null }) {
  const t = useMessages();
  if (resume === null) return null;
  return (
    <Stack gap={1}>
      <Text variant="title">{t('continueLearning')}</Text>
      <Text variant="large">{resume.conceptTitle}</Text>
      <Text variant="caption" muted>
        {t('sessionSummary', {
          session: resume.sessionTitle,
          reason: t(STUDY_REASON_MESSAGES[resume.reason]),
          topic: resume.topic,
        })}
      </Text>
    </Stack>
  );
}

function HomeRecommendationBlock({
  recommendation,
}: {
  readonly recommendation: StudyHomeRecommendation | null;
}) {
  const t = useMessages();
  if (recommendation === null) return null;
  return (
    <Stack gap={1}>
      <Text variant="title">{t('nextUp')}</Text>
      <Text variant="large">{recommendation.title}</Text>
      <Inline gap={2}>
        <StatusBadge
          label={t(STUDY_REASON_MESSAGES[recommendation.reason])}
          tone={studyReasonTone(recommendation.reason)}
        />
        <Text variant="caption" muted>
          {t('topicLabel', { topic: recommendation.topic })}
        </Text>
      </Inline>
    </Stack>
  );
}

interface HomeActionsContentProps {
  readonly resume: StudyHomeResume | null;
  readonly recommendation: StudyHomeRecommendation | null;
  readonly busy: boolean;
  readonly loading: boolean;
  readonly disabledReason?: string | null;
  readonly onStart?: () => void;
  readonly onContinue?: () => void;
  readonly onNext?: () => void;
  readonly onReview?: () => void;
  readonly onCheckLevel?: () => void;
  readonly onOpenActions: () => void;
  readonly empty?: StudyHomePanelProps['empty'];
  readonly nextReviewAt?: string;
  readonly unmetPrerequisites?: readonly string[];
  readonly onRefresh?: () => void;
  readonly refreshing: boolean;
  readonly onFinish?: () => void;
}

function HomeActionsContent({
  resume,
  recommendation,
  busy,
  loading,
  disabledReason,
  onStart,
  onContinue,
  onNext,
  onReview,
  onCheckLevel,
  onOpenActions,
  empty,
  nextReviewAt,
  unmetPrerequisites,
  onRefresh,
  refreshing,
  onFinish,
}: HomeActionsContentProps) {
  const t = useMessages();
  const dueReviewRecommendation = resume === null && recommendation?.reason === 'review';
  const hasSecondary = onNext !== undefined || onReview !== undefined || onCheckLevel !== undefined;
  return (
    <>
      <HomeResumeBlock resume={resume} />
      {resume === null ? <HomeRecommendationBlock recommendation={recommendation} /> : null}
      <StudyActionBar
        hasResume={resume !== null}
        startLabel={dueReviewRecommendation ? 'Continue' : 'Start'}
        onStart={onStart}
        onContinue={onContinue}
        busy={busy || loading}
        disabledReason={disabledReason}
      />
      {hasSecondary ? (
        <Inline gap={2}>
          <Button
            variant="outline"
            onPress={onOpenActions}
            disabled={busy || loading || (disabledReason?.trim().length ?? 0) > 0}
            testID="study-home-actions"
            hint={t('studyHint')}
          >
            {t('study')}
          </Button>
        </Inline>
      ) : null}
      {empty !== undefined && empty !== null ? (
        <StudyEmptyNotice
          reason={empty}
          nextReviewAt={nextReviewAt}
          unmetPrerequisites={unmetPrerequisites}
          onRefresh={onRefresh}
          refreshing={refreshing}
          onFinish={onFinish}
        />
      ) : null}
    </>
  );
}

export function StudyHomePanel({
  loading = false,
  stale = false,
  error,
  refreshing = false,
  onRefresh,
  resume,
  recommendation,
  busy = false,
  disabledReason,
  onStart,
  onContinue,
  onNext,
  onReview,
  onCheckLevel,
  empty,
  nextReviewAt,
  unmetPrerequisites,
  onFinish,
  graphEmpty = false,
  firstConcept,
  placementPicker,
}: StudyHomePanelProps) {
  const [actionsOpen, setActionsOpen] = useState(false);
  const t = useMessages();
  const activeResume = resume ?? null;
  const activeRecommendation = recommendation ?? null;
  const errorNotice = error ?? null;
  const secondaryLocked = busy || loading || (disabledReason?.trim().length ?? 0) > 0;
  function runAction(action: () => void) {
    setActionsOpen(false);
    action();
  }
  const showLoading = loading && activeResume === null && !graphEmpty;
  let content: ReactNode;
  if (showLoading) {
    content = (
      <View style={{ minHeight: 160 }}>
        <LoadingState label={t('loadingStudyPlan')} />
      </View>
    );
  } else if (graphEmpty && firstConcept !== undefined && firstConcept !== null) {
    content = (
      <Stack gap={3}>
        <Text variant="title">{t('emptyNoConceptsTitle')}</Text>
        <StudyFirstConceptForm {...firstConcept} />
      </Stack>
    );
  } else {
    content = (
      <HomeActionsContent
        resume={activeResume}
        recommendation={activeRecommendation}
        busy={busy}
        loading={loading}
        disabledReason={disabledReason}
        onStart={onStart}
        onContinue={onContinue}
        onNext={onNext}
        onReview={onReview}
        onCheckLevel={onCheckLevel}
        onOpenActions={() => setActionsOpen(true)}
        empty={empty}
        nextReviewAt={nextReviewAt}
        unmetPrerequisites={unmetPrerequisites}
        onRefresh={onRefresh}
        refreshing={refreshing}
        onFinish={onFinish}
      />
    );
  }
  return (
    <View className="w-full min-w-0">
      <Stack gap={4}>
        <View className="w-full min-w-0 rounded-xl border border-border bg-surface1 p-4">
          <Stack gap={4}>
            <HomeErrorNotice error={errorNotice} onRefresh={onRefresh} refreshing={refreshing} />
            <HomeStaleNotice stale={stale} onRefresh={onRefresh} refreshing={refreshing} />
            {content}
          </Stack>
        </View>
        {placementPicker !== undefined && placementPicker !== null ? (
          <StudyPlacementPicker {...placementPicker} />
        ) : null}
      </Stack>
      <AdaptiveModalSheet
        open={actionsOpen}
        title={t('study')}
        onClose={() => setActionsOpen(false)}
      >
        <Stack gap={1}>
          {onNext !== undefined ? (
            <PressRow
              label={t('next')}
              description={t('nextHint')}
              disabled={secondaryLocked}
              onPress={() => runAction(onNext)}
            />
          ) : null}
          {onReview !== undefined ? (
            <PressRow
              label={t('review')}
              description={t('reviewHint')}
              disabled={secondaryLocked}
              onPress={() => runAction(onReview)}
            />
          ) : null}
          {onCheckLevel !== undefined ? (
            <PressRow
              label={t('level')}
              description={t('levelHint')}
              disabled={secondaryLocked}
              onPress={() => runAction(onCheckLevel)}
            />
          ) : null}
        </Stack>
      </AdaptiveModalSheet>
    </View>
  );
}
