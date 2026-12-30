// New file (not derived from Paseo): trusted program offer and generation review card.
// Generation never auto-submits; only explicit learner actions call app callbacks.

import { useState, type ReactNode } from 'react';
import { View } from 'react-native';

import { localizeMessage, useMessages } from '../../../messages';
import { Button } from '../controls/button';
import { Field } from '../controls/field';
import { Alert, StatusBadge } from '../feedback';
import { Inline, Section, Stack, Text } from '../layout';
import { AdaptiveModalSheet } from '../overlays';
import type { StudyNotice } from '../study/types';
import {
  formatProgramAttempts,
  formatProgramConceptCount,
  formatProgramDiffSummary,
  PROGRAM_OFFER_NOTE,
  PROGRAM_REJECT_MESSAGE,
  PROGRAM_REJECT_TITLE,
  PROGRAM_REVISION_FIELD_LABEL,
  PROGRAM_REVISION_REQUIRED_MESSAGE,
  PROGRAM_SHOW_MORE_LABEL,
  PROGRAM_STALE_CAPTION,
  PROGRAM_TOKEN_MISSING_CAPTION,
  TUTOR_PROGRAM_CONCEPT_STATUS_MESSAGES,
  TUTOR_PROGRAM_HEADINGS,
  TUTOR_PROGRAM_STATUS_LABELS,
  TUTOR_PROGRAM_STATUS_TONES,
} from './copy';
import type {
  TutorProgramApplyInput,
  TutorProgramCardProps,
  TutorProgramConcept,
  TutorProgramDiff,
  TutorProgramMessageInput,
  TutorProgramRecord,
  TutorProgramReviseInput,
  TutorProgramStatus,
} from './types';

const MAX_VISIBLE_CONCEPTS = 50;
const MAX_VISIBLE_ISSUES = 5;
const CARD_CLASS = 'w-full min-w-0 gap-3 rounded-xl border border-border bg-surface1 p-4';

function ProgramArticle({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}) {
  return (
    <View role="article" accessibilityLabel={label} className={CARD_CLASS}>
      {children}
    </View>
  );
}

function ProgramHeading({
  heading,
  badges,
}: {
  readonly heading: string;
  readonly badges: React.ReactNode;
}) {
  return (
    <Stack gap={2}>
      <Text variant="title">{heading}</Text>
      <Inline gap={2}>{badges}</Inline>
    </Stack>
  );
}

function ProgramStatusBadge({
  status,
  busy,
}: {
  readonly status: TutorProgramStatus | undefined;
  readonly busy: boolean;
}) {
  const t = useMessages();
  return (
    <>
      {status !== undefined ? (
        <StatusBadge
          label={t(TUTOR_PROGRAM_STATUS_LABELS[status])}
          tone={TUTOR_PROGRAM_STATUS_TONES[status]}
        />
      ) : null}
      {busy ? <StatusBadge label={t('saving')} tone="warning" /> : null}
    </>
  );
}

function ProgramAlerts({
  error,
  notice,
  reason,
}: {
  readonly error?: StudyNotice | null;
  readonly notice?: StudyNotice | null;
  readonly reason: string | null;
}) {
  const t = useMessages();
  return (
    <>
      {error ? <Alert title={error.title} message={error.message} /> : null}
      {notice ? <Alert title={notice.title} message={notice.message} /> : null}
      {reason !== null ? (
        <Text variant="caption" muted>
          {localizeMessage(reason, t)}
        </Text>
      ) : null}
    </>
  );
}

function ProgramValidationIssues({
  diagnostics,
}: {
  readonly diagnostics?: readonly { readonly message: string }[];
}) {
  const t = useMessages();
  const issues = diagnostics ?? [];
  if (issues.length === 0) return null;
  const visible = issues.slice(0, MAX_VISIBLE_ISSUES);
  const hidden = issues.length - visible.length;
  return (
    <Section title={t('programValidationIssues')}>
      <Stack gap={1}>
        {visible.map((issue, index) => (
          <Text key={`${index}:${issue.message}`} measure>
            {`- ${issue.message}`}
          </Text>
        ))}
        {hidden > 0 ? (
          <Text variant="caption" muted>
            {t('moreIssues', { count: hidden })}
          </Text>
        ) : null}
      </Stack>
    </Section>
  );
}

function ProgramOffer({
  goal,
  busy,
  locked,
  reason,
  error,
  notice,
  onGenerate,
  onDismiss,
}: {
  readonly goal: string;
  readonly busy: boolean;
  readonly locked: boolean;
  readonly reason: string | null;
  readonly error?: StudyNotice | null;
  readonly notice?: StudyNotice | null;
  readonly onGenerate?: () => void;
  readonly onDismiss?: () => void;
}) {
  const t = useMessages();
  const goalText = goal.trim();
  return (
    <ProgramArticle label={t('programArticleOffer')}>
      <ProgramHeading
        heading={t(TUTOR_PROGRAM_HEADINGS.offer)}
        badges={
          <>
            <StatusBadge label={t('programArticleOffer')} />
            {busy ? <StatusBadge label={t('saving')} tone="warning" /> : null}
          </>
        }
      />
      <Section title={t('goalSection')}>
        <Text measure>{goalText.length > 0 ? goalText : t('noGoal')}</Text>
      </Section>
      <Text variant="caption" muted>
        {t(PROGRAM_OFFER_NOTE)}
      </Text>
      <ProgramAlerts error={error} notice={notice} reason={reason} />
      <Inline gap={2}>
        {onGenerate ? (
          <Button variant="accent" onPress={onGenerate} busy={busy} disabled={locked}>
            {t('generateProgram')}
          </Button>
        ) : null}
        {onDismiss ? (
          <Button variant="quiet" onPress={onDismiss}>
            {t('dismissAction')}
          </Button>
        ) : null}
      </Inline>
    </ProgramArticle>
  );
}

function GeneratingProgram({
  messageId,
  generationId,
  status,
  record,
  busy,
  locked,
  reason,
  error,
  notice,
  onCancel,
}: {
  readonly messageId: string;
  readonly generationId: string;
  readonly status: 'queued' | 'running';
  readonly record?: TutorProgramRecord;
  readonly busy: boolean;
  readonly locked: boolean;
  readonly reason: string | null;
  readonly error?: StudyNotice | null;
  readonly notice?: StudyNotice | null;
  readonly onCancel?: (input: TutorProgramMessageInput) => void;
}) {
  const t = useMessages();
  const attempts = record?.attempts ?? 0;
  const maxAttempts = record?.maxAttempts ?? 0;
  const showCancel = onCancel !== undefined && generationId.length > 0;
  return (
    <ProgramArticle label={t('programArticleGeneration')}>
      <ProgramHeading
        heading={t(TUTOR_PROGRAM_HEADINGS[status])}
        badges={<ProgramStatusBadge status={status} busy={busy} />}
      />
      {attempts > 0 && maxAttempts > 0 ? (
        <Text variant="label">{formatProgramAttempts(attempts, maxAttempts, t)}</Text>
      ) : (
        <Text muted measure>
          {status === 'queued' ? t('waitingQueue') : t('preparingProgram')}
        </Text>
      )}
      <Text variant="caption" muted>
        {t('keepChattingDuringProgram')}
      </Text>
      <ProgramAlerts error={error} notice={notice} reason={reason} />
      {showCancel ? (
        <Inline gap={2}>
          <Button
            variant="outline"
            onPress={() => onCancel({ messageId, generationId })}
            disabled={locked}
          >
            {t('cancelGeneration')}
          </Button>
        </Inline>
      ) : null}
    </ProgramArticle>
  );
}

function FailedProgram({
  messageId,
  generationId,
  record,
  busy,
  locked,
  reason,
  error,
  notice,
  onRetry,
  onDismiss,
}: {
  readonly messageId: string;
  readonly generationId: string;
  readonly record?: TutorProgramRecord;
  readonly busy: boolean;
  readonly locked: boolean;
  readonly reason: string | null;
  readonly error?: StudyNotice | null;
  readonly notice?: StudyNotice | null;
  readonly onRetry?: (input: TutorProgramMessageInput) => void;
  readonly onDismiss?: () => void;
}) {
  const t = useMessages();
  const recordedMessage = record?.error?.message.trim() ?? '';
  const message = recordedMessage.length > 0 ? recordedMessage : t('programFailedFallback');
  const retryAllowed = record?.error?.retryable !== false;
  return (
    <ProgramArticle label={t('programArticleGeneration')}>
      <ProgramHeading
        heading={t(TUTOR_PROGRAM_HEADINGS.failed)}
        badges={<ProgramStatusBadge status="failed" busy={busy} />}
      />
      <Alert title={t('generationFailed')} message={message} />
      {record && record.attempts > 0 && record.maxAttempts > 0 ? (
        <Text variant="caption" muted>
          {formatProgramAttempts(record.attempts, record.maxAttempts, t)}
        </Text>
      ) : null}
      <ProgramValidationIssues diagnostics={record?.diagnostics} />
      <ProgramAlerts error={error} notice={notice} reason={reason} />
      <Inline gap={2}>
        {onRetry && retryAllowed && generationId.length > 0 ? (
          <Button
            variant="outline"
            onPress={() => onRetry({ messageId, generationId })}
            disabled={locked}
          >
            {t('retry')}
          </Button>
        ) : null}
        {onDismiss ? (
          <Button variant="quiet" onPress={onDismiss}>
            {t('dismissAction')}
          </Button>
        ) : null}
      </Inline>
    </ProgramArticle>
  );
}

function EndedProgram({
  messageId,
  generationId,
  status,
  busy,
  locked,
  reason,
  error,
  notice,
  onRetry,
  onDismiss,
}: {
  readonly messageId: string;
  readonly generationId: string;
  readonly status: 'cancelled' | 'rejected';
  readonly busy: boolean;
  readonly locked: boolean;
  readonly reason: string | null;
  readonly error?: StudyNotice | null;
  readonly notice?: StudyNotice | null;
  readonly onRetry?: (input: TutorProgramMessageInput) => void;
  readonly onDismiss?: () => void;
}) {
  const t = useMessages();
  return (
    <ProgramArticle label={t('programArticleGeneration')}>
      <ProgramHeading
        heading={t(TUTOR_PROGRAM_HEADINGS[status])}
        badges={<ProgramStatusBadge status={status} busy={busy} />}
      />
      <Text muted measure>
        {t('noChangesApplied')}
      </Text>
      <ProgramAlerts error={error} notice={notice} reason={reason} />
      <Inline gap={2}>
        {onRetry && generationId.length > 0 ? (
          <Button
            variant="outline"
            onPress={() => onRetry({ messageId, generationId })}
            disabled={locked}
          >
            {t('generateProgram')}
          </Button>
        ) : null}
        {onDismiss ? (
          <Button variant="quiet" onPress={onDismiss}>
            {t('dismissAction')}
          </Button>
        ) : null}
      </Inline>
    </ProgramArticle>
  );
}

function AppliedProgram({
  record,
  busy,
  onStartLearning,
  onCheckLevel,
  onOpenGraph,
}: {
  readonly record?: TutorProgramRecord;
  readonly busy: boolean;
  readonly onStartLearning?: () => void;
  readonly onCheckLevel?: () => void;
  readonly onOpenGraph?: () => void;
}) {
  const t = useMessages();
  const title = record?.document?.program.trim();
  const concepts = record?.document?.concepts.length ?? 0;
  return (
    <ProgramArticle label={t('programArticleApplied')}>
      <ProgramHeading
        heading={t(TUTOR_PROGRAM_HEADINGS.applied)}
        badges={<ProgramStatusBadge status="applied" busy={busy} />}
      />
      <Section title={t('programSummarySection')}>
        <Text variant="large">{title && title.length > 0 ? title : t('programReady')}</Text>
        {concepts > 0 ? (
          <Text variant="caption" muted>
            {t('conceptsReadyCount', { count: concepts })}
          </Text>
        ) : null}
      </Section>
      <Text muted measure>
        {t('conceptsReadyText')}
      </Text>
      <Inline gap={2}>
        {onStartLearning ? (
          <Button variant="accent" onPress={onStartLearning} disabled={busy}>
            {t('startLearning')}
          </Button>
        ) : null}
        {onCheckLevel ? (
          <Button variant="outline" onPress={onCheckLevel} disabled={busy}>
            {t('level')}
          </Button>
        ) : null}
        {onOpenGraph ? (
          <Button variant="quiet" onPress={onOpenGraph} disabled={busy}>
            {t('openGraph')}
          </Button>
        ) : null}
      </Inline>
    </ProgramArticle>
  );
}

function groupConceptsByTopic(
  concepts: readonly TutorProgramConcept[],
  fallback: string,
): readonly { readonly topic: string; readonly concepts: TutorProgramConcept[] }[] {
  const groups: { topic: string; concepts: TutorProgramConcept[] }[] = [];
  for (const concept of concepts) {
    const topic = concept.topic?.trim() || fallback;
    const group = groups.find((candidate) => candidate.topic === topic);
    if (group) group.concepts.push(concept);
    else groups.push({ topic, concepts: [concept] });
  }
  return groups;
}

function prerequisiteTitles(
  prerequisites: readonly string[] | undefined,
  concepts: readonly TutorProgramConcept[],
): string[] {
  const ids = prerequisites ?? [];
  return ids.map((id) => concepts.find((concept) => concept.id === id)?.title ?? id);
}

function conceptStatusTone(status: 'created' | 'updated' | 'unchanged' | undefined) {
  if (status === 'created') return 'success' as const;
  if (status === 'updated') return 'warning' as const;
  return undefined;
}

function ConceptRow({
  concept,
  docConcepts,
  diff,
}: {
  readonly concept: TutorProgramConcept;
  readonly docConcepts: readonly TutorProgramConcept[];
  readonly diff?: TutorProgramDiff;
}) {
  const t = useMessages();
  const status = diff?.concepts.find((entry) => entry.id === concept.id)?.status;
  const prerequisites = prerequisiteTitles(concept.prerequisites, docConcepts);
  const description = concept.description?.trim() ?? '';
  return (
    <View className="min-w-0 gap-1 rounded-md border border-border bg-surface2 p-3">
      <View className="flex-row flex-wrap items-center gap-2">
        <Text variant="label">{concept.title}</Text>
        {status ? (
          <StatusBadge
            label={t(TUTOR_PROGRAM_CONCEPT_STATUS_MESSAGES[status])}
            tone={conceptStatusTone(status)}
          />
        ) : null}
      </View>
      {description.length > 0 ? <Text measure>{description}</Text> : null}
      <Text variant="caption" muted>
        {prerequisites.length > 0
          ? t('prerequisitesInline', { list: prerequisites.join(', ') })
          : t('noPrerequisites')}
      </Text>
    </View>
  );
}

function ProgramConcepts({ record }: { readonly record?: TutorProgramRecord }) {
  const t = useMessages();
  const concepts = record?.document?.concepts ?? [];
  const [visibleCount, setVisibleCount] = useState(MAX_VISIBLE_CONCEPTS);
  if (concepts.length === 0) {
    return (
      <Section title={t('topicsAndPrerequisites')}>
        <Text muted measure>
          {t('noConceptPreview')}
        </Text>
      </Section>
    );
  }
  const visible = concepts.slice(0, visibleCount);
  const groups = groupConceptsByTopic(visible, t('generalTopic'));
  const hidden = concepts.length - visible.length;
  return (
    <Section title={t('topicsAndPrerequisites')}>
      <Stack gap={3}>
        {groups.map((group) => (
          <Stack key={group.topic} gap={2}>
            <Text variant="label" muted>
              {group.topic}
            </Text>
            {group.concepts.map((concept) => (
              <ConceptRow
                key={concept.id}
                concept={concept}
                docConcepts={concepts}
                diff={record?.diff}
              />
            ))}
          </Stack>
        ))}
        {hidden > 0 ? (
          <>
            <Text variant="caption" muted>
              {formatProgramConceptCount(visible.length, concepts.length, t)}
            </Text>
            <Inline gap={2}>
              <Button
                variant="outline"
                onPress={() =>
                  setVisibleCount((current) =>
                    Math.min(current + MAX_VISIBLE_CONCEPTS, concepts.length),
                  )
                }
              >
                {t(PROGRAM_SHOW_MORE_LABEL)}
              </Button>
            </Inline>
          </>
        ) : null}
      </Stack>
    </Section>
  );
}

function ProgramChanges({ record }: { readonly record?: TutorProgramRecord }) {
  const t = useMessages();
  const diff = record?.diff;
  if (!diff) {
    return (
      <Section title={t('changesToApply')}>
        <Text muted measure>
          {t('noChangePreview')}
        </Text>
      </Section>
    );
  }
  const { summary } = diff;
  return (
    <Section title={t('changesToApply')}>
      <Text>{formatProgramDiffSummary(summary, t)}</Text>
    </Section>
  );
}

function ProgramSummary({ record }: { readonly record?: TutorProgramRecord }) {
  const t = useMessages();
  const title = record?.document?.program.trim();
  const conceptCount = record?.document?.concepts.length ?? 0;
  const instruction = record?.instruction?.trim() ?? '';
  return (
    <Section title={t('programSummarySection')}>
      <Text variant="large">{title && title.length > 0 ? title : t('proposedProgram')}</Text>
      {conceptCount > 0 ? (
        <Text variant="caption" muted>
          {t('conceptCount', { count: conceptCount })}
        </Text>
      ) : (
        <Text variant="caption" muted>
          {t('programDetailsUnavailable')}
        </Text>
      )}
      {instruction.length > 0 ? (
        <Text variant="caption" muted>
          {t('requestedRevision', { instruction })}
        </Text>
      ) : null}
    </Section>
  );
}

type ProgramDialog = 'revise' | 'reject' | null;

interface ProgramReviewDialogsProps {
  readonly dialog: ProgramDialog;
  readonly instruction: string;
  readonly instructionError: string | null;
  readonly busy: boolean;
  readonly locked: boolean;
  readonly onInstructionChange: (value: string) => void;
  readonly onClose: () => void;
  readonly onSubmitRevision: () => void;
  readonly onConfirmReject: () => void;
}

function ProgramReviewDialogs({
  dialog,
  instruction,
  instructionError,
  busy,
  locked,
  onInstructionChange,
  onClose,
  onSubmitRevision,
  onConfirmReject,
}: ProgramReviewDialogsProps) {
  const t = useMessages();
  return (
    <>
      <AdaptiveModalSheet
        open={dialog === 'revise'}
        title={t('reviseProgram')}
        onClose={onClose}
        footer={
          <Inline gap={2}>
            <Button variant="outline" onPress={onClose} disabled={busy}>
              {t('keepProgram')}
            </Button>
            <Button variant="accent" onPress={onSubmitRevision} busy={busy} disabled={locked}>
              {t('sendRevision')}
            </Button>
          </Inline>
        }
      >
        <Stack gap={3}>
          <Text measure>{t('reviseProgramHelp')}</Text>
          <Field
            label={t(PROGRAM_REVISION_FIELD_LABEL)}
            value={instruction}
            onChangeText={onInstructionChange}
            multiline
            maxLength={4000}
            error={instructionError}
            editable={!locked}
            placeholder={t('revisionPlaceholder')}
          />
        </Stack>
      </AdaptiveModalSheet>
      <AdaptiveModalSheet
        open={dialog === 'reject'}
        title={t(PROGRAM_REJECT_TITLE)}
        onClose={onClose}
        footer={
          <Inline gap={2}>
            <Button variant="outline" onPress={onClose} disabled={busy}>
              {t('keepProgram')}
            </Button>
            <Button variant="outline" onPress={onConfirmReject} disabled={locked}>
              {t('rejectProgram')}
            </Button>
          </Inline>
        }
      >
        <Text measure>{t(PROGRAM_REJECT_MESSAGE)}</Text>
      </AdaptiveModalSheet>
    </>
  );
}

interface ProgramReviewActionsProps {
  readonly reviewToken: string | undefined;
  readonly busy: boolean;
  readonly locked: boolean;
  readonly onApply?: (reviewToken: string) => void;
  readonly onRequestRevision?: () => void;
  readonly onRequestReject?: () => void;
}

function ProgramReviewActions({
  reviewToken,
  busy,
  locked,
  onApply,
  onRequestRevision,
  onRequestReject,
}: ProgramReviewActionsProps) {
  const t = useMessages();
  const token = reviewToken?.trim() ?? '';
  const hasToken = token.length > 0;
  return (
    <Stack gap={2}>
      <Inline gap={2}>
        {onApply ? (
          <Button
            variant="accent"
            onPress={() => onApply(token)}
            busy={busy}
            disabled={locked || !hasToken}
          >
            {t('applyProgram')}
          </Button>
        ) : null}
        {onRequestRevision ? (
          <Button variant="outline" onPress={onRequestRevision} disabled={locked}>
            {t('requestRevision')}
          </Button>
        ) : null}
        {onRequestReject ? (
          <Button variant="outline" onPress={onRequestReject} disabled={locked}>
            {t('rejectShort')}
          </Button>
        ) : null}
      </Inline>
      {!hasToken ? (
        <Text variant="caption" muted>
          {t(PROGRAM_TOKEN_MISSING_CAPTION)}
        </Text>
      ) : null}
    </Stack>
  );
}

interface ReadyProgramReviewProps {
  readonly messageId: string;
  readonly generationId: string;
  readonly reviewToken?: string;
  readonly record?: TutorProgramRecord;
  readonly busy: boolean;
  readonly locked: boolean;
  readonly reason: string | null;
  readonly error?: StudyNotice | null;
  readonly notice?: StudyNotice | null;
  readonly onApply?: (input: TutorProgramApplyInput) => void;
  readonly onRevise?: (input: TutorProgramReviseInput) => void;
  readonly onReject?: (input: TutorProgramMessageInput) => void;
}

function ReadyProgramReview({
  messageId,
  generationId,
  reviewToken,
  record,
  busy,
  locked,
  reason,
  error,
  notice,
  onApply,
  onRevise,
  onReject,
}: ReadyProgramReviewProps) {
  const t = useMessages();
  const [dialog, setDialog] = useState<ProgramDialog>(null);
  const [instruction, setInstruction] = useState('');
  const [instructionError, setInstructionError] = useState<string | null>(null);

  function closeDialog() {
    setDialog(null);
    setInstructionError(null);
  }

  function submitRevision() {
    if (locked) return;
    const trimmed = instruction.trim();
    if (trimmed.length === 0) {
      setInstructionError(t(PROGRAM_REVISION_REQUIRED_MESSAGE));
      return;
    }
    onRevise?.({ messageId, generationId, instruction: trimmed });
    setInstruction('');
    setInstructionError(null);
    setDialog(null);
  }

  function confirmReject() {
    if (locked) return;
    onReject?.({ messageId, generationId });
    setDialog(null);
  }

  return (
    <ProgramArticle label={t('programArticleReview')}>
      <ProgramHeading
        heading={t(TUTOR_PROGRAM_HEADINGS.ready)}
        badges={<ProgramStatusBadge status="ready" busy={busy} />}
      />
      <ProgramSummary record={record} />
      <ProgramValidationIssues diagnostics={record?.diagnostics} />
      <ProgramChanges record={record} />
      <ProgramConcepts record={record} />
      <ProgramAlerts error={error} notice={notice} reason={reason} />
      <ProgramReviewActions
        reviewToken={reviewToken}
        busy={busy}
        locked={locked}
        onApply={
          onApply ? (token) => onApply({ messageId, generationId, reviewToken: token }) : undefined
        }
        onRequestRevision={onRevise ? () => setDialog('revise') : undefined}
        onRequestReject={onReject ? () => setDialog('reject') : undefined}
      />
      <ProgramReviewDialogs
        dialog={dialog}
        instruction={instruction}
        instructionError={instructionError}
        busy={busy}
        locked={locked}
        onInstructionChange={(value) => {
          setInstruction(value);
          setInstructionError(null);
        }}
        onClose={closeDialog}
        onSubmitRevision={submitRevision}
        onConfirmReject={confirmReject}
      />
    </ProgramArticle>
  );
}

function ProgramLifecycle({
  messageId,
  generationId,
  status,
  record,
  reviewToken,
  busy,
  locked,
  reason,
  error,
  notice,
  onRetry,
  onCancel,
  onReject,
  onRevise,
  onApply,
  onStartLearning,
  onCheckLevel,
  onOpenGraph,
  onDismiss,
}: {
  readonly messageId: string;
  readonly generationId: string;
  readonly status: TutorProgramStatus;
  readonly record?: TutorProgramRecord;
  readonly reviewToken?: string;
  readonly busy: boolean;
  readonly locked: boolean;
  readonly reason: string | null;
  readonly error?: StudyNotice | null;
  readonly notice?: StudyNotice | null;
  readonly onRetry?: TutorProgramCardProps['onRetry'];
  readonly onCancel?: TutorProgramCardProps['onCancel'];
  readonly onReject?: TutorProgramCardProps['onReject'];
  readonly onRevise?: TutorProgramCardProps['onRevise'];
  readonly onApply?: TutorProgramCardProps['onApply'];
  readonly onStartLearning?: () => void;
  readonly onCheckLevel?: () => void;
  readonly onOpenGraph?: () => void;
  readonly onDismiss?: () => void;
}) {
  if (status === 'queued' || status === 'running') {
    return (
      <GeneratingProgram
        messageId={messageId}
        generationId={generationId}
        status={status}
        record={record}
        busy={busy}
        locked={locked}
        reason={reason}
        error={error}
        notice={notice}
        onCancel={onCancel}
      />
    );
  }
  if (status === 'ready') {
    return (
      <ReadyProgramReview
        key={`${messageId}:${generationId}`}
        messageId={messageId}
        generationId={generationId}
        reviewToken={reviewToken}
        record={record}
        busy={busy}
        locked={locked}
        reason={reason}
        error={error}
        notice={notice}
        onApply={onApply}
        onRevise={onRevise}
        onReject={onReject}
      />
    );
  }
  if (status === 'failed') {
    return (
      <FailedProgram
        messageId={messageId}
        generationId={generationId}
        record={record}
        busy={busy}
        locked={locked}
        reason={reason}
        error={error}
        notice={notice}
        onRetry={onRetry}
        onDismiss={onDismiss}
      />
    );
  }
  if (status === 'cancelled' || status === 'rejected') {
    return (
      <EndedProgram
        messageId={messageId}
        generationId={generationId}
        status={status}
        busy={busy}
        locked={locked}
        reason={reason}
        error={error}
        notice={notice}
        onRetry={onRetry}
        onDismiss={onDismiss}
      />
    );
  }
  return (
    <AppliedProgram
      record={record}
      busy={busy}
      onStartLearning={onStartLearning}
      onCheckLevel={onCheckLevel}
      onOpenGraph={onOpenGraph}
    />
  );
}

export function TutorProgramCard({
  messageId,
  goal,
  state,
  busy = false,
  disabledReason,
  error,
  notice,
  onGenerate,
  onRetry,
  staleProgram = false,
  onCancel,
  onReject,
  onRevise,
  onApply,
  onStartLearning,
  onCheckLevel,
  onOpenGraph,
  onDismiss,
}: TutorProgramCardProps) {
  const t = useMessages();
  const reason = disabledReason?.trim() ? disabledReason.trim() : null;
  const reasonText = [reason, staleProgram ? t(PROGRAM_STALE_CAPTION) : null]
    .filter((part): part is string => part !== null)
    .join(' ');
  const effectiveReason = reasonText.length > 0 ? reasonText : null;
  const locked = busy || effectiveReason !== null;
  const program = state?.program ?? null;
  const dismissalKey = program === null ? `${messageId}:offer` : `${messageId}:${program.status}`;
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  if (dismissedKey === dismissalKey) return null;

  function dismiss() {
    setDismissedKey(dismissalKey);
    onDismiss?.();
  }

  if (program === null) {
    return (
      <ProgramOffer
        goal={goal}
        busy={busy}
        locked={locked}
        reason={effectiveReason}
        error={error}
        notice={notice}
        onGenerate={onGenerate ? () => onGenerate(messageId) : undefined}
        onDismiss={dismiss}
      />
    );
  }

  return (
    <ProgramLifecycle
      messageId={messageId}
      generationId={program.generationId}
      status={program.status}
      record={state?.record}
      reviewToken={state?.reviewToken}
      busy={busy}
      locked={locked}
      reason={effectiveReason}
      error={error}
      notice={notice}
      onRetry={onRetry}
      onCancel={onCancel}
      onReject={onReject}
      onRevise={onRevise}
      onApply={onApply}
      onStartLearning={onStartLearning}
      onCheckLevel={onCheckLevel}
      onOpenGraph={onOpenGraph}
      onDismiss={dismiss}
    />
  );
}
