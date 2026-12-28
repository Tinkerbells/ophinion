// New file (not derived from Paseo): in-chat question bank panel over the exercise settings RPC.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { View } from 'react-native';
import { observer } from 'mobx-react-lite';
import { useRouter } from 'expo-router';
import {
  EXERCISE_GENERATION_COUNT_MAX,
  EXERCISE_GENERATION_COUNT_MIN,
  EXERCISE_TEST_COUNT_MAX,
  EXERCISE_TEST_COUNT_MIN,
  type ExerciseAction,
  type ExerciseFormat,
  type ExerciseJob,
  type ExerciseMode,
  type ExercisePin,
  type ExercisePreview,
  type ExerciseResult,
  type ExerciseSummary,
} from '@ophinion/protocol/llm';
import {
  AdaptiveModalSheet,
  Alert,
  Button,
  Checkbox,
  Field,
  Inline,
  LoadingState,
  Section,
  SelectField,
  SettingsGroup,
  Stack,
  StatusBadge,
  Switch,
  Text,
} from '@ophinion/ui';
import { useLearningConnection } from '../learning/connection-provider';
import { useShellModel } from './context';
import { chatId } from './session-history';
import {
  EXERCISE_FORMAT_OPTIONS,
  EXERCISE_MODE_OPTIONS,
  boundedExerciseNotice,
  canEditExerciseStatus,
  emptyExerciseForm,
  exerciseErrorText,
  exerciseJobStatusBadgeTone,
  exerciseJobStatusLabel,
  exerciseRetireCopy,
  exerciseStatusBadgeTone,
  exerciseStatusLabel,
  exerciseSummaryMeta,
  formFromPreview,
  mergeQuestions,
  parseGenerationCount,
  parseTestCount,
  questionPinKey,
  testScopeSummary,
  validateExerciseForm,
  type ExerciseFormErrors,
  type ExerciseFormField,
  type ExerciseFormState,
} from './exercise-bank-logic';

export interface ExerciseBankPanelProps {
  readonly sessionId?: string;
}

type BankView = 'browse' | 'create' | 'edit' | 'detail' | 'generate' | 'job' | 'practice' | 'test';

interface GenerateFormState {
  readonly conceptId: string;
  readonly mode: ExerciseMode;
  readonly count: string;
  readonly oneOff: boolean;
}

interface PracticeFormState {
  readonly conceptId: string;
  readonly mode: '' | ExerciseMode;
  readonly repeat: boolean;
}

interface TestFormState {
  readonly conceptId: string;
  readonly count: string;
  readonly repeat: boolean;
}

interface BankNotice {
  readonly title: string;
  readonly message: string;
}

type GenerateFormErrors = Partial<Record<'conceptId' | 'mode' | 'count', string>>;

interface SelectOption {
  readonly label: string;
  readonly value: string;
}

const EMPTY_GENERATE_FORM: GenerateFormState = {
  conceptId: '',
  mode: 'recall',
  count: '1',
  oneOff: false,
};

const EMPTY_PRACTICE_FORM: PracticeFormState = {
  conceptId: '',
  mode: '',
  repeat: false,
};

const EMPTY_TEST_FORM: TestFormState = {
  conceptId: '',
  count: '',
  repeat: false,
};

function serverNoticeText(result: ExerciseResult | null, fallback: string): string {
  if (result?.notice !== undefined && result.notice.trim().length > 0) {
    return boundedExerciseNotice(result.notice);
  }
  return fallback;
}

function pinOf(summary: ExerciseSummary): ExercisePin {
  return { questionId: summary.questionId, questionRevision: summary.questionRevision };
}

interface BrowseViewProps {
  readonly questions: readonly ExerciseSummary[];
  readonly job: ExerciseJob | null;
  readonly before?: string;
  readonly conceptFilter: string;
  readonly conceptOptions: readonly SelectOption[];
  readonly conceptTitle: (conceptId: string) => string;
  readonly busy: string | null;
  readonly locked: boolean;
  readonly onConceptFilterChange: (value: string) => void;
  readonly onRefresh: () => void;
  readonly onLoadMore: () => void;
  readonly onCreate: () => void;
  readonly onGenerate: () => void;
  readonly onPractice: () => void;
  readonly onTest: () => void;
  readonly onJobs: () => void;
  readonly onInspect: (summary: ExerciseSummary) => void;
  readonly onStartPinned: (summary: ExerciseSummary, repeat: boolean) => void;
}

function BrowseView({
  questions,
  job,
  before,
  conceptFilter,
  conceptOptions,
  conceptTitle,
  busy,
  locked,
  onConceptFilterChange,
  onRefresh,
  onLoadMore,
  onCreate,
  onGenerate,
  onPractice,
  onTest,
  onJobs,
  onInspect,
  onStartPinned,
}: BrowseViewProps) {
  const listing = busy === 'list';
  const actionsDisabled = locked || busy !== null;
  let listContent: ReactElement;
  if (listing && questions.length === 0) {
    listContent = <LoadingState label="Loading questions" />;
  } else if (questions.length === 0) {
    listContent = (
      <Text variant="body" muted>
        No questions yet. Create one manually or generate candidates.
      </Text>
    );
  } else {
    listContent = (
      <View testID="exercise-bank-list">
        <Stack gap={2}>
          {questions.map((item) => {
            const itemLocked = actionsDisabled;
            const key = questionPinKey(item);
            const repeated = item.exposed;
            let practiceButton: ReactElement | null = null;
            if (item.status === 'approved') {
              practiceButton = (
                <Button
                  variant="outline"
                  size="sm"
                  onPress={() => onStartPinned(item, repeated)}
                  disabled={itemLocked}
                  testID={`exercise-bank-item-${repeated ? 'repeat' : 'practice'}-${item.questionId}`}
                >
                  {repeated ? 'Repeat question' : 'Practice question'}
                </Button>
              );
            }
            return (
              <View key={key} testID={`exercise-bank-item-${item.questionId}`}>
                <SettingsGroup>
                  <Stack gap={2}>
                    <Text numberOfLines={3}>{item.prompt}</Text>
                    <Text variant="caption" muted>
                      {exerciseSummaryMeta(item, conceptTitle(item.conceptId))}
                    </Text>
                    <Inline gap={2}>
                      <StatusBadge
                        label={exerciseStatusLabel(item.status)}
                        tone={exerciseStatusBadgeTone(item.status)}
                      />
                      <StatusBadge label={repeated ? 'Exposed' : 'Unseen'} />
                    </Inline>
                    <Inline gap={2}>
                      <Button
                        variant="quiet"
                        size="sm"
                        onPress={() => onInspect(item)}
                        disabled={itemLocked}
                        testID={`exercise-bank-item-inspect-${item.questionId}`}
                      >
                        Inspect
                      </Button>
                      {practiceButton}
                    </Inline>
                  </Stack>
                </SettingsGroup>
              </View>
            );
          })}
        </Stack>
      </View>
    );
  }
  return (
    <View testID="exercise-bank-browse">
      <Stack gap={3}>
        <Inline gap={2}>
          <Button
            size="sm"
            onPress={onPractice}
            disabled={actionsDisabled}
            testID="exercise-bank-practice"
          >
            Practice
          </Button>
          <Button
            variant="outline"
            size="sm"
            onPress={onCreate}
            disabled={actionsDisabled}
            testID="exercise-bank-create"
          >
            Create question
          </Button>
          <Button
            variant="outline"
            size="sm"
            onPress={onGenerate}
            disabled={actionsDisabled}
            testID="exercise-bank-generate"
          >
            Generate questions
          </Button>
          <Button
            variant="outline"
            size="sm"
            onPress={onTest}
            disabled={actionsDisabled}
            testID="exercise-bank-test"
          >
            Start test
          </Button>
          <Button
            variant="outline"
            size="sm"
            onPress={onJobs}
            disabled={actionsDisabled}
            testID="exercise-bank-jobs"
          >
            Jobs
          </Button>
        </Inline>
        <Stack gap={2}>
          <SelectField
            label="Concept filter"
            value={conceptFilter}
            options={conceptOptions}
            onChange={onConceptFilterChange}
            disabled={actionsDisabled}
            testID="exercise-bank-concept-filter"
          />
          <Inline>
            <Button
              variant="outline"
              size="sm"
              onPress={onRefresh}
              busy={listing}
              disabled={actionsDisabled && !listing}
              testID="exercise-bank-refresh"
            >
              Refresh questions
            </Button>
          </Inline>
        </Stack>
        {job !== null ? (
          <Text variant="caption" muted>
            {`Generation job: ${exerciseJobStatusLabel(job.status)}${job.oneOff ? ' (one-off)' : ''}`}
          </Text>
        ) : null}
        {listContent}
        {before !== undefined ? (
          <Inline>
            <Button
              variant="outline"
              size="sm"
              onPress={onLoadMore}
              busy={listing}
              disabled={actionsDisabled && !listing}
              testID="exercise-bank-load-more"
            >
              Load more
            </Button>
          </Inline>
        ) : null}
      </Stack>
    </View>
  );
}

interface DetailViewProps {
  readonly preview: ExercisePreview;
  readonly conceptTitle: string;
  readonly busy: string | null;
  readonly locked: boolean;
  readonly confirmRetire: boolean;
  readonly onBack: () => void;
  readonly onEdit: () => void;
  readonly onApprove: () => void;
  readonly onRetire: () => void;
  readonly onConfirmRetire: () => void;
  readonly onCancelRetire: () => void;
  readonly onStartPinned: () => void;
}

interface DetailActionsProps {
  readonly status: ExercisePreview['status'];
  readonly origin: ExercisePreview['origin'];
  readonly exposed: boolean;
  readonly busy: string | null;
  readonly locked: boolean;
  readonly confirmRetire: boolean;
  readonly onEdit: () => void;
  readonly onApprove: () => void;
  readonly onRetire: () => void;
  readonly onConfirmRetire: () => void;
  readonly onCancelRetire: () => void;
  readonly onStartPinned: () => void;
}

function DetailActions({
  status,
  origin,
  exposed,
  busy,
  locked,
  confirmRetire,
  onEdit,
  onApprove,
  onRetire,
  onConfirmRetire,
  onCancelRetire,
  onStartPinned,
}: DetailActionsProps) {
  if (confirmRetire) {
    const retireCopy = exerciseRetireCopy(origin);
    return (
      <Stack gap={2}>
        <Alert title={retireCopy.title} message={retireCopy.message} />
        <Inline gap={2}>
          <Button
            variant="outline"
            size="sm"
            onPress={onConfirmRetire}
            busy={busy === 'retire'}
            disabled={locked || (busy !== null && busy !== 'retire')}
            testID="exercise-bank-confirm-retire"
          >
            Confirm retire
          </Button>
          <Button
            variant="quiet"
            size="sm"
            onPress={onCancelRetire}
            disabled={busy !== null}
            testID="exercise-bank-cancel-retire"
          >
            Cancel
          </Button>
        </Inline>
      </Stack>
    );
  }
  const actionsDisabled = locked || busy !== null;
  const canEdit = canEditExerciseStatus(status);
  let primary: ReactElement | null = null;
  if (status === 'approved') {
    const action = 'start';
    primary = (
      <Button
        size="sm"
        onPress={onStartPinned}
        busy={busy === action}
        disabled={actionsDisabled && busy !== action}
        testID="exercise-bank-detail-start"
      >
        {exposed ? 'Repeat question' : 'Practice question'}
      </Button>
    );
  } else if (status === 'candidate' || status === 'disputed') {
    primary = (
      <Button
        size="sm"
        onPress={onApprove}
        busy={busy === 'approve'}
        disabled={actionsDisabled && busy !== 'approve'}
        testID="exercise-bank-approve"
      >
        Approve question
      </Button>
    );
  } else if (status === 'private') {
    primary = (
      <Button
        size="sm"
        onPress={onApprove}
        busy={busy === 'approve'}
        disabled={actionsDisabled && busy !== 'approve'}
        testID="exercise-bank-promote"
      >
        Promote to bank
      </Button>
    );
  }
  return (
    <Inline gap={2}>
      {primary}
      {canEdit ? (
        <Button
          variant="outline"
          size="sm"
          onPress={onEdit}
          disabled={actionsDisabled}
          testID="exercise-bank-edit"
        >
          Edit question
        </Button>
      ) : null}
      {status !== 'retired' ? (
        <Button
          variant="outline"
          size="sm"
          onPress={onRetire}
          disabled={actionsDisabled}
          testID="exercise-bank-retire"
        >
          Retire question
        </Button>
      ) : null}
    </Inline>
  );
}

function DetailView({
  preview,
  conceptTitle,
  busy,
  locked,
  confirmRetire,
  onBack,
  onEdit,
  onApprove,
  onRetire,
  onConfirmRetire,
  onCancelRetire,
  onStartPinned,
}: DetailViewProps) {
  const draft = preview.draft;
  return (
    <View testID="exercise-bank-detail">
      <Stack gap={3}>
        <Inline>
          <Button variant="quiet" size="sm" onPress={onBack} testID="exercise-bank-back">
            Back
          </Button>
        </Inline>
        <Text variant="sectionTitle">Question details</Text>
        <Text>{draft.prompt}</Text>
        <Text variant="caption" muted>
          {exerciseSummaryMeta(preview, conceptTitle)}
        </Text>
        <Inline gap={2}>
          <StatusBadge
            label={exerciseStatusLabel(preview.status)}
            tone={exerciseStatusBadgeTone(preview.status)}
          />
          <StatusBadge label={preview.exposed ? 'Exposed' : 'Unseen'} />
        </Inline>
        <Section title="Reference">
          <View testID="exercise-bank-detail-reference">
            <Text>{draft.reference}</Text>
          </View>
        </Section>
        {draft.options !== undefined ? (
          <Section title="Options">
            <Stack gap={1}>
              {draft.options.map((option, index) => (
                <Text key={`${index}-${option}`}>{`${index + 1}. ${option}`}</Text>
              ))}
            </Stack>
            {draft.key !== undefined ? (
              <Text variant="caption" muted>{`Answer key: ${draft.key.join(', ')}`}</Text>
            ) : null}
          </Section>
        ) : null}
        {draft.reasoning !== undefined && draft.reasoning.length > 0 ? (
          <Section title="Reasoning prompts">
            <Stack gap={1}>
              {draft.reasoning.map((item, index) => (
                <Text key={`${index}-${item}`}>{`${index + 1}. ${item}`}</Text>
              ))}
            </Stack>
          </Section>
        ) : null}
        {draft.hint !== undefined || draft.worked !== undefined || draft.scaffold !== undefined ? (
          <Section title="Assistance">
            <Stack gap={1}>
              {draft.hint !== undefined ? <Text>{`Hint: ${draft.hint}`}</Text> : null}
              {draft.worked !== undefined ? <Text>{`Worked example: ${draft.worked}`}</Text> : null}
              {draft.scaffold !== undefined ? <Text>{`Scaffold: ${draft.scaffold}`}</Text> : null}
            </Stack>
          </Section>
        ) : null}
        {draft.source !== undefined ? (
          <Section title="Source">
            <Text>{draft.source}</Text>
          </Section>
        ) : null}
        <DetailActions
          status={preview.status}
          origin={preview.origin}
          exposed={preview.exposed}
          busy={busy}
          locked={locked}
          confirmRetire={confirmRetire}
          onEdit={onEdit}
          onApprove={onApprove}
          onRetire={onRetire}
          onConfirmRetire={onConfirmRetire}
          onCancelRetire={onCancelRetire}
          onStartPinned={onStartPinned}
        />
      </Stack>
    </View>
  );
}

interface FormViewProps {
  readonly mode: 'create' | 'edit';
  readonly form: ExerciseFormState;
  readonly errors: ExerciseFormErrors;
  readonly conceptOptions: readonly SelectOption[];
  readonly busy: string | null;
  readonly locked: boolean;
  readonly onChange: (patch: Partial<ExerciseFormState>) => void;
  readonly onSubmit: () => void;
  readonly onCancel: () => void;
}

function keyDescription(format: ExerciseFormat): string {
  if (format === 'choice') return 'One 1-based option number.';
  if (format === 'multiChoice') return 'Comma-separated 1-based option numbers.';
  return 'Comma-separated 1-based option numbers in the correct order.';
}

function FormView({
  mode,
  form,
  errors,
  conceptOptions,
  busy,
  locked,
  onChange,
  onSubmit,
  onCancel,
}: FormViewProps) {
  const editing = mode === 'edit';
  const fieldsDisabled = locked || busy !== null;
  return (
    <View testID="exercise-bank-form">
      <Stack gap={3}>
        <Text variant="sectionTitle">{editing ? 'Edit question' : 'Create question'}</Text>
        <SelectField
          label="Concept"
          value={form.conceptId}
          options={conceptOptions}
          placeholder="Choose a concept"
          onChange={(value) => onChange({ conceptId: value })}
          error={errors.conceptId ?? null}
          disabled={fieldsDisabled}
          testID="exercise-bank-form-concept"
        />
        <SelectField
          label="Mode"
          value={form.mode}
          options={EXERCISE_MODE_OPTIONS}
          onChange={(value) => onChange({ mode: value as ExerciseMode })}
          error={errors.mode ?? null}
          disabled={fieldsDisabled}
          testID="exercise-bank-form-mode"
        />
        <SelectField
          label="Format"
          value={form.format}
          options={EXERCISE_FORMAT_OPTIONS}
          onChange={(value) => onChange({ format: value as ExerciseFormat })}
          error={errors.format ?? null}
          disabled={fieldsDisabled}
          testID="exercise-bank-form-format"
        />
        <Field
          label="Prompt"
          value={form.prompt}
          onChangeText={(value) => onChange({ prompt: value })}
          error={errors.prompt ?? null}
          description="Markdown up to 4096 characters. Code blocks stay inert."
          multiline
          editable={!fieldsDisabled}
          testID="exercise-bank-form-prompt"
        />
        {form.format !== 'answer' ? (
          <>
            <Field
              label="Options"
              value={form.options}
              onChangeText={(value) => onChange({ options: value })}
              error={errors.options ?? null}
              description="One option per line. Use 2 to 8 distinct options, each up to 200 characters."
              multiline
              editable={!fieldsDisabled}
              testID="exercise-bank-form-options"
            />
            <Field
              label="Answer key"
              value={form.key}
              onChangeText={(value) => onChange({ key: value })}
              error={errors.key ?? null}
              description={keyDescription(form.format)}
              editable={!fieldsDisabled}
              testID="exercise-bank-form-key"
            />
          </>
        ) : null}
        <Field
          label="Reference"
          value={form.reference}
          onChangeText={(value) => onChange({ reference: value })}
          error={errors.reference ?? null}
          description="Solution or grading rubric. Required."
          multiline
          editable={!fieldsDisabled}
          testID="exercise-bank-form-reference"
        />
        <Field
          label="Reasoning prompts"
          value={form.reasoning}
          onChangeText={(value) => onChange({ reasoning: value })}
          error={errors.reasoning ?? null}
          description="Optional. Up to three prompts, one per line, each up to 300 characters."
          multiline
          editable={!fieldsDisabled}
          testID="exercise-bank-form-reasoning"
        />
        <Field
          label="Hint"
          value={form.hint}
          onChangeText={(value) => onChange({ hint: value })}
          error={errors.hint ?? null}
          description="Optional, up to 1024 characters."
          multiline
          editable={!fieldsDisabled}
          testID="exercise-bank-form-hint"
        />
        <Field
          label="Worked example"
          value={form.worked}
          onChangeText={(value) => onChange({ worked: value })}
          error={errors.worked ?? null}
          description="Optional, up to 1024 characters."
          multiline
          editable={!fieldsDisabled}
          testID="exercise-bank-form-worked"
        />
        <Field
          label="Scaffold"
          value={form.scaffold}
          onChangeText={(value) => onChange({ scaffold: value })}
          error={errors.scaffold ?? null}
          description="Optional, up to 1024 characters."
          multiline
          editable={!fieldsDisabled}
          testID="exercise-bank-form-scaffold"
        />
        <Field
          label="Source locator"
          value={form.source}
          onChangeText={(value) => onChange({ source: value })}
          error={errors.source ?? null}
          description="Optional source locator (up to 300 characters). A nonblank source marks the question as sourced."
          editable={!fieldsDisabled}
          testID="exercise-bank-form-source"
        />
        <Inline gap={2}>
          <Button
            onPress={onSubmit}
            busy={busy === 'save'}
            disabled={locked || (busy !== null && busy !== 'save')}
            testID="exercise-bank-save"
          >
            {editing ? 'Save changes' : 'Save question'}
          </Button>
          <Button
            variant="quiet"
            onPress={onCancel}
            disabled={busy !== null}
            testID="exercise-bank-form-cancel"
          >
            Cancel
          </Button>
        </Inline>
      </Stack>
    </View>
  );
}

interface GenerateViewProps {
  readonly form: GenerateFormState;
  readonly consent: boolean;
  readonly errors: GenerateFormErrors;
  readonly countError: string | null;
  readonly conceptOptions: readonly SelectOption[];
  readonly modelId: string | undefined;
  readonly modelLabel: string;
  readonly tutorEnabled: boolean;
  readonly tutorLoading: boolean;
  readonly busy: string | null;
  readonly locked: boolean;
  readonly onChange: (patch: Partial<GenerateFormState>) => void;
  readonly onConsentChange: (checked: boolean) => void;
  readonly onSubmit: () => void;
  readonly onCancel: () => void;
}

function GenerateView({
  form,
  consent,
  errors,
  countError,
  conceptOptions,
  modelId,
  modelLabel,
  tutorEnabled,
  tutorLoading,
  busy,
  locked,
  onChange,
  onConsentChange,
  onSubmit,
  onCancel,
}: GenerateViewProps) {
  const blocked = !tutorEnabled || modelId === undefined;
  const valid =
    form.conceptId.trim().length > 0 &&
    countError === null &&
    parseGenerationCount(form.count, form.oneOff).error === null;
  const canSubmit = !locked && busy === null && consent && valid && !blocked;
  return (
    <View testID="exercise-bank-generate-view">
      <Stack gap={3}>
        <Inline>
          <Button
            variant="quiet"
            size="sm"
            onPress={onCancel}
            disabled={busy !== null}
            testID="exercise-bank-generate-cancel"
          >
            Cancel
          </Button>
        </Inline>
        <Text variant="sectionTitle">Generate questions</Text>
        <View testID="exercise-bank-generate-model">
          <Text variant="caption" muted>
            {`Selected model: ${modelLabel}`}
          </Text>
        </View>
        {blocked ? (
          <Alert
            title="Tutor required"
            message={
              tutorLoading
                ? 'Checking tutor access for the selected model.'
                : 'Enable the tutor for the selected model in Models before generating questions.'
            }
          />
        ) : null}
        <SelectField
          label="Concept"
          value={form.conceptId}
          options={conceptOptions}
          placeholder="Choose a concept"
          onChange={(value) => onChange({ conceptId: value })}
          error={errors.conceptId ?? null}
          disabled={locked || busy !== null}
          testID="exercise-bank-generate-concept"
        />
        <SelectField
          label="Mode"
          value={form.mode}
          options={EXERCISE_MODE_OPTIONS}
          onChange={(value) => onChange({ mode: value as ExerciseMode })}
          error={errors.mode ?? null}
          disabled={locked || busy !== null}
          testID="exercise-bank-generate-mode"
        />
        <Field
          label="Number of questions"
          value={form.count}
          onChangeText={(value) => onChange({ count: value })}
          error={countError ?? errors.count ?? null}
          description={`Enter a whole number between ${EXERCISE_GENERATION_COUNT_MIN} and ${EXERCISE_GENERATION_COUNT_MAX}.`}
          inputMode="numeric"
          editable={!locked && busy === null}
          testID="exercise-bank-generate-count"
        />
        <Switch
          label="One-off only"
          description="Deliver one question without adding it to the reusable bank."
          checked={form.oneOff}
          onCheckedChange={(checked) => onChange({ oneOff: checked })}
          disabled={locked || busy !== null}
          testID="exercise-bank-generate-one-off"
        />
        <Checkbox
          label="Allow model generation"
          description="Uses the selected model and may spend provider budget."
          checked={consent}
          onCheckedChange={onConsentChange}
          disabled={locked || busy !== null || blocked}
          testID="exercise-bank-generate-consent"
        />
        <Inline gap={2}>
          <Button
            onPress={onSubmit}
            busy={busy === 'generate'}
            disabled={!canSubmit && busy !== 'generate'}
            testID="exercise-bank-generate-submit"
          >
            Generate questions
          </Button>
        </Inline>
      </Stack>
    </View>
  );
}

interface JobViewProps {
  readonly job: ExerciseJob | null;
  readonly busy: string | null;
  readonly locked: boolean;
  readonly onCheckStatus: () => void;
  readonly onCancelJob: () => void;
  readonly onOpenPin: (pin: ExercisePin) => void;
  readonly onReviewQuestions: () => void;
  readonly onRestartGeneration: () => void;
  readonly onBack: () => void;
}

function JobView({
  job,
  busy,
  locked,
  onCheckStatus,
  onCancelJob,
  onOpenPin,
  onReviewQuestions,
  onRestartGeneration,
  onBack,
}: JobViewProps) {
  const actionsDisabled = locked || busy !== null;
  if (job === null) {
    return (
      <View testID="exercise-bank-job-view">
        <Stack gap={3}>
          <Inline>
            <Button variant="quiet" size="sm" onPress={onBack} testID="exercise-bank-back">
              Back
            </Button>
          </Inline>
          <Text variant="sectionTitle">Generation job</Text>
          <Text muted>No generation job yet.</Text>
        </Stack>
      </View>
    );
  }
  const pins = job.pins ?? [];
  const active = job.status === 'queued' || job.status === 'running';
  const canCheck = active || (job.status === 'ready' && job.oneOff && pins.length === 0);
  const canCancel = active;
  const canReview = job.status === 'ready' && !job.oneOff;
  const canRestart = job.status === 'failed' || job.status === 'cancelled';
  return (
    <View testID="exercise-bank-job-view">
      <Stack gap={3}>
        <Inline>
          <Button variant="quiet" size="sm" onPress={onBack} testID="exercise-bank-back">
            Back
          </Button>
        </Inline>
        <Text variant="sectionTitle">Generation job</Text>
        <Inline gap={2}>
          <StatusBadge
            label={exerciseJobStatusLabel(job.status)}
            tone={exerciseJobStatusBadgeTone(job.status)}
          />
          <View testID="exercise-bank-job-status">
            <Text>{`Job status: ${exerciseJobStatusLabel(job.status)}`}</Text>
          </View>
        </Inline>
        <Text variant="caption" muted>
          {job.oneOff ? 'One-off question' : 'Reusable bank questions'}
        </Text>
        {job.notice !== undefined && job.notice.trim().length > 0 ? (
          <Alert title="Question bank notice" message={boundedExerciseNotice(job.notice)} />
        ) : null}
        {pins.length > 0 ? (
          <Stack gap={2}>
            <Text variant="label">{`Ready questions: ${pins.length}`}</Text>
            {job.oneOff ? (
              <Inline gap={2}>
                {pins.map((pin, index) => (
                  <Button
                    key={questionPinKey(pin)}
                    variant="outline"
                    size="sm"
                    onPress={() => onOpenPin(pin)}
                    busy={busy === 'start'}
                    disabled={actionsDisabled && busy !== 'start'}
                    testID={`exercise-bank-open-question-${index + 1}`}
                  >
                    {pins.length === 1 ? 'Open question' : `Open question ${index + 1}`}
                  </Button>
                ))}
              </Inline>
            ) : null}
          </Stack>
        ) : null}
        {job.status === 'ready' && job.oneOff && pins.length === 0 ? (
          <Text muted>Check status to load the ready question.</Text>
        ) : null}
        <Inline gap={2}>
          {canCheck ? (
            <Button
              variant="outline"
              size="sm"
              onPress={onCheckStatus}
              busy={busy === 'job'}
              disabled={actionsDisabled && busy !== 'job'}
              testID="exercise-bank-check-status"
            >
              Check status
            </Button>
          ) : null}
          {canCancel ? (
            <Button
              variant="outline"
              size="sm"
              onPress={onCancelJob}
              busy={busy === 'cancelJob'}
              disabled={actionsDisabled && busy !== 'cancelJob'}
              testID="exercise-bank-cancel-job"
            >
              Cancel job
            </Button>
          ) : null}
          {canReview ? (
            <Button
              size="sm"
              onPress={onReviewQuestions}
              busy={busy === 'list'}
              disabled={actionsDisabled && busy !== 'list'}
              testID="exercise-bank-review-questions"
            >
              Review questions
            </Button>
          ) : null}
          {canRestart ? (
            <Button
              variant="outline"
              size="sm"
              onPress={onRestartGeneration}
              disabled={actionsDisabled}
              testID="exercise-bank-restart-generation"
            >
              Restart generation
            </Button>
          ) : null}
        </Inline>
      </Stack>
    </View>
  );
}

interface PracticeViewProps {
  readonly form: PracticeFormState;
  readonly conceptOptions: readonly SelectOption[];
  readonly busy: string | null;
  readonly locked: boolean;
  readonly onChange: (patch: Partial<PracticeFormState>) => void;
  readonly onStart: (guided: boolean) => void;
  readonly onCancel: () => void;
}

function PracticeView({
  form,
  conceptOptions,
  busy,
  locked,
  onChange,
  onStart,
  onCancel,
}: PracticeViewProps) {
  const actionsDisabled = locked || busy !== null;
  const modeOptions: readonly SelectOption[] = [
    { label: 'Any mode', value: '' },
    ...EXERCISE_MODE_OPTIONS,
  ];
  return (
    <View testID="exercise-bank-practice-view">
      <Stack gap={3}>
        <Inline>
          <Button
            variant="quiet"
            size="sm"
            onPress={onCancel}
            disabled={busy !== null}
            testID="exercise-bank-practice-cancel"
          >
            Cancel
          </Button>
        </Inline>
        <Text variant="sectionTitle">Practice</Text>
        <SelectField
          label="Concept scope"
          value={form.conceptId}
          options={conceptOptions}
          onChange={(value) => onChange({ conceptId: value })}
          disabled={actionsDisabled}
          testID="exercise-bank-practice-concept"
        />
        <SelectField
          label="Mode scope"
          value={form.mode}
          options={modeOptions}
          onChange={(value) => onChange({ mode: value as '' | ExerciseMode })}
          disabled={actionsDisabled}
          testID="exercise-bank-practice-mode"
        />
        <Switch
          label="Allow repeating seen questions"
          description="Off selects unseen questions first."
          checked={form.repeat}
          onCheckedChange={(checked) => onChange({ repeat: checked })}
          disabled={actionsDisabled}
          testID="exercise-bank-practice-repeat"
        />
        <Inline gap={2}>
          <Button
            onPress={() => onStart(false)}
            busy={busy === 'start'}
            disabled={locked || (busy !== null && busy !== 'start')}
            testID="exercise-bank-start-practice"
          >
            Start practice
          </Button>
          <Button
            variant="outline"
            onPress={() => onStart(true)}
            busy={busy === 'start-guided'}
            disabled={locked || (busy !== null && busy !== 'start-guided')}
            testID="exercise-bank-start-guided"
          >
            Start guided practice
          </Button>
        </Inline>
      </Stack>
    </View>
  );
}

interface TestViewProps {
  readonly form: TestFormState;
  readonly countError: string | null;
  readonly scopeSummary: string;
  readonly conceptOptions: readonly SelectOption[];
  readonly busy: string | null;
  readonly locked: boolean;
  readonly onChange: (patch: Partial<TestFormState>) => void;
  readonly onSubmit: () => void;
  readonly onCancel: () => void;
}

function TestView({
  form,
  countError,
  scopeSummary,
  conceptOptions,
  busy,
  locked,
  onChange,
  onSubmit,
  onCancel,
}: TestViewProps) {
  const actionsDisabled = locked || busy !== null;
  return (
    <View testID="exercise-bank-test-view">
      <Stack gap={3}>
        <Inline>
          <Button
            variant="quiet"
            size="sm"
            onPress={onCancel}
            disabled={busy !== null}
            testID="exercise-bank-test-cancel"
          >
            Cancel
          </Button>
        </Inline>
        <Text variant="sectionTitle">Start test</Text>
        <Field
          label="Number of questions"
          value={form.count}
          onChangeText={(value) => onChange({ count: value })}
          error={countError}
          description={`Enter a whole number between ${EXERCISE_TEST_COUNT_MIN} and ${EXERCISE_TEST_COUNT_MAX}.`}
          inputMode="numeric"
          editable={!actionsDisabled}
          testID="exercise-bank-test-count"
        />
        <SelectField
          label="Concept scope"
          value={form.conceptId}
          options={conceptOptions}
          onChange={(value) => onChange({ conceptId: value })}
          disabled={actionsDisabled}
          testID="exercise-bank-test-concept"
        />
        <Switch
          label="Allow repeating seen questions"
          description="Off selects unseen questions first."
          checked={form.repeat}
          onCheckedChange={(checked) => onChange({ repeat: checked })}
          disabled={actionsDisabled}
          testID="exercise-bank-test-repeat"
        />
        <View testID="exercise-bank-test-summary">
          <Text variant="body" muted>
            {scopeSummary}
          </Text>
        </View>
        <Inline gap={2}>
          <Button
            onPress={onSubmit}
            busy={busy === 'test'}
            disabled={locked || (busy !== null && busy !== 'test')}
            testID="exercise-bank-test-submit"
          >
            Start test
          </Button>
        </Inline>
      </Stack>
    </View>
  );
}

export const ExerciseBankPanel = observer(function ExerciseBankPanel({
  sessionId,
}: ExerciseBankPanelProps) {
  const model = useShellModel();
  const learning = useLearningConnection();
  const router = useRouter();

  const [open, setOpen] = useState(false);
  const [homeSessionId, setHomeSessionId] = useState(() => chatId('session'));
  const [resetEpoch, setResetEpoch] = useState(0);
  const [view, setView] = useState<BankView>('browse');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<BankNotice | null>(null);

  const [questions, setQuestions] = useState<readonly ExerciseSummary[]>([]);
  const [before, setBefore] = useState<string | undefined>(undefined);
  const [conceptFilter, setConceptFilter] = useState('');
  const [detail, setDetail] = useState<ExercisePreview | null>(null);
  const [confirmRetire, setConfirmRetire] = useState(false);

  const [newDraft, setNewDraft] = useState<ExerciseFormState>(() => emptyExerciseForm());
  const [editDraft, setEditDraft] = useState<ExerciseFormState | null>(null);
  const [editingPin, setEditingPin] = useState<ExercisePin | null>(null);
  const [requireSource, setRequireSource] = useState(false);
  const [formErrors, setFormErrors] = useState<ExerciseFormErrors>({});

  const [generateForm, setGenerateForm] = useState<GenerateFormState>(EMPTY_GENERATE_FORM);
  const [generateErrors, setGenerateErrors] = useState<GenerateFormErrors>({});
  const [generateConsent, setGenerateConsent] = useState(false);
  const [job, setJob] = useState<ExerciseJob | null>(null);

  const [practiceForm, setPracticeForm] = useState<PracticeFormState>(EMPTY_PRACTICE_FORM);
  const [testForm, setTestForm] = useState<TestFormState>(EMPTY_TEST_FORM);
  const [testError, setTestError] = useState<string | null>(null);

  const busyRef = useRef<string | null>(null);
  const requestSeq = useRef(0);
  const loadedFor = useRef<string | null>(null);
  const lastIdentity = useRef(model.historyIdentity);
  const lastSessionId = useRef(sessionId);

  const ready = learning.status === 'ready';
  const locked = !ready;
  const panelSessionId = sessionId ?? homeSessionId;
  const listKey = `${resetEpoch}|${panelSessionId}|${conceptFilter}`;

  const conceptOptions = useMemo<readonly SelectOption[]>(
    () => [
      { label: 'Any concept', value: '' },
      ...learning.graph.map((concept) => ({
        label: concept.title.trim() || concept.id,
        value: concept.id,
      })),
    ],
    [learning.graph],
  );
  const requiredConceptOptions = useMemo<readonly SelectOption[]>(
    () => conceptOptions.filter((option) => option.value !== ''),
    [conceptOptions],
  );
  const conceptTitles = useMemo(() => {
    const titles = new Map<string, string>();
    for (const concept of learning.graph)
      titles.set(concept.id, concept.title.trim() || concept.id);
    return titles;
  }, [learning.graph]);
  const conceptTitle = useCallback(
    (conceptId: string) => conceptTitles.get(conceptId) ?? conceptId,
    [conceptTitles],
  );

  const modelId = model.activeModelSelection.modelId;
  const modelLabel =
    model.modelCatalog.find((option) => option.id === modelId)?.label ??
    modelId ??
    'No model selected';
  const tutorEnabled = model.tutorEnabledForSelection(model.activeModelSelection);
  const tutorLoading = model.tutorAccessLoadingFor(modelId);

  const resetPanelState = useCallback(() => {
    requestSeq.current += 1;
    busyRef.current = null;
    setBusy(null);
    setQuestions([]);
    setBefore(undefined);
    setConceptFilter('');
    setDetail(null);
    setConfirmRetire(false);
    setNotice(null);
    setError(null);
    setJob(null);
    setGenerateConsent(false);
    setGenerateErrors({});
    setGenerateForm(EMPTY_GENERATE_FORM);
    setPracticeForm(EMPTY_PRACTICE_FORM);
    setTestForm(EMPTY_TEST_FORM);
    setTestError(null);
    setNewDraft(emptyExerciseForm());
    setEditDraft(null);
    setEditingPin(null);
    setRequireSource(false);
    setFormErrors({});
    setView('browse');
    loadedFor.current = null;
    setResetEpoch((epoch) => epoch + 1);
  }, []);

  useEffect(() => {
    if (lastIdentity.current === model.historyIdentity) return;
    lastIdentity.current = model.historyIdentity;
    setHomeSessionId(chatId('session'));
    resetPanelState();
  }, [model.historyIdentity, resetPanelState]);

  useEffect(() => {
    if (lastSessionId.current === sessionId) return;
    lastSessionId.current = sessionId;
    resetPanelState();
  }, [sessionId, resetPanelState]);

  useEffect(() => {
    if (!open || modelId === undefined) return;
    void model.ensureTutorAccess(modelId);
  }, [open, model, modelId]);

  const runAction = useCallback(
    async (action: ExerciseAction, label: string): Promise<ExerciseResult | null> => {
      if (busyRef.current !== null) return null;
      const seq = requestSeq.current;
      busyRef.current = label;
      setBusy(label);
      setError(null);
      try {
        const result = await model.exerciseAction(action);
        if (seq !== requestSeq.current) return null;
        return result;
      } catch (caught) {
        if (seq === requestSeq.current) setError(exerciseErrorText(caught));
        return null;
      } finally {
        if (seq === requestSeq.current) {
          busyRef.current = null;
          setBusy(null);
        }
      }
    },
    [model],
  );

  function applyQuestionListResult(result: ExerciseResult, reset: boolean): void {
    const nextBefore =
      result.before !== undefined && result.before.length > 0 ? result.before : undefined;
    if (reset) {
      setQuestions(result.questions ?? []);
    } else {
      setQuestions((current) => mergeQuestions(current, result.questions ?? []));
    }
    setBefore(nextBefore);
    if (result.job !== undefined) setJob(result.job);
    if (result.notice !== undefined && result.notice.trim().length > 0) {
      setNotice({
        title: 'Question bank notice',
        message: boundedExerciseNotice(result.notice),
      });
    }
  }

  const loadQuestions = useCallback(
    async (options: {
      readonly reset: boolean;
      readonly conceptId: string;
      readonly before?: string;
    }) => {
      const seq = requestSeq.current;
      busyRef.current = 'list';
      setBusy('list');
      setError(null);
      try {
        const base = { sessionId: panelSessionId, operationId: chatId('operation') };
        const result = await model.exerciseAction({
          kind: 'list',
          ...base,
          ...(options.conceptId.length > 0 ? { conceptId: options.conceptId } : {}),
          ...(options.before !== undefined ? { before: options.before } : {}),
        });
        if (seq !== requestSeq.current) return;
        applyQuestionListResult(result, options.reset);
      } catch (caught) {
        if (seq === requestSeq.current) setError(exerciseErrorText(caught));
      } finally {
        if (seq === requestSeq.current) {
          busyRef.current = null;
          setBusy(null);
        }
      }
    },
    [model, panelSessionId],
  );

  useEffect(() => {
    if (!open || !ready) return;
    if (busyRef.current !== null) return;
    if (loadedFor.current === listKey) return;
    loadedFor.current = listKey;
    void loadQuestions({ reset: true, conceptId: conceptFilter });
  }, [open, ready, busy, listKey, conceptFilter, loadQuestions]);

  function routeToSession(nextSessionId: string): void {
    if (sessionId === undefined) router.replace(`/sessions/${nextSessionId}`);
    else if (nextSessionId !== sessionId) router.navigate(`/sessions/${nextSessionId}`);
  }

  function openPanel(): void {
    setOpen(true);
    setError(null);
    setNotice(null);
    const key = `${resetEpoch}|${panelSessionId}|${conceptFilter}`;
    if (ready && busyRef.current === null) {
      loadedFor.current = key;
      void loadQuestions({ reset: true, conceptId: conceptFilter });
    }
  }

  function closePanel(): void {
    setOpen(false);
    setConfirmRetire(false);
    setError(null);
    setNotice(null);
    setView('browse');
    loadedFor.current = null;
  }

  function changeView(next: BankView): void {
    setError(null);
    setNotice(null);
    setConfirmRetire(false);
    setView(next);
  }

  function refreshQuestions(reset = true): void {
    loadedFor.current = listKey;
    void loadQuestions({ reset, conceptId: conceptFilter });
  }

  async function startPinned(summary: ExerciseSummary, repeat: boolean): Promise<void> {
    const result = await runAction(
      {
        kind: 'start',
        sessionId: panelSessionId,
        operationId: chatId('operation'),
        pin: pinOf(summary),
        repeat,
      },
      'start',
    );
    if (!result) return;
    if (result.step !== undefined) {
      setOpen(false);
      routeToSession(result.step.sessionId);
      return;
    }
    if (result.notice !== undefined && result.notice.trim().length > 0) {
      setNotice({ title: 'Question bank notice', message: boundedExerciseNotice(result.notice) });
    }
  }

  async function openOneOffPin(pin: ExercisePin): Promise<void> {
    const result = await runAction(
      {
        kind: 'start',
        sessionId: panelSessionId,
        operationId: chatId('operation'),
        pin,
      },
      'start',
    );
    if (!result) return;
    if (result.step !== undefined) {
      setOpen(false);
      routeToSession(result.step.sessionId);
      return;
    }
    if (result.notice !== undefined && result.notice.trim().length > 0) {
      setNotice({ title: 'Question bank notice', message: boundedExerciseNotice(result.notice) });
    }
  }

  async function inspectSummary(summary: ExerciseSummary): Promise<void> {
    setConfirmRetire(false);
    const pin = pinOf(summary);
    const result = await runAction(
      {
        kind: 'inspect',
        sessionId: panelSessionId,
        operationId: chatId('operation'),
        pin,
      },
      'inspect',
    );
    if (!result) return;
    if (result.preview === undefined) {
      setError('The daemon did not return the question preview.');
      return;
    }
    setDetail({ ...result.preview, exposed: true });
    setQuestions((current) =>
      current.map((item) =>
        questionPinKey(item) === questionPinKey(pin) ? { ...item, exposed: true } : item,
      ),
    );
    if (result.notice !== undefined && result.notice.trim().length > 0) {
      setNotice({ title: 'Question bank notice', message: boundedExerciseNotice(result.notice) });
    }
    setError(null);
    setConfirmRetire(false);
    setView('detail');
  }

  async function approveDetail(): Promise<void> {
    if (detail === null) return;
    const promoting = detail.status === 'private';
    const result = await runAction(
      {
        kind: 'approve',
        sessionId: panelSessionId,
        operationId: chatId('operation'),
        pin: pinOf(detail),
      },
      'approve',
    );
    if (!result) return;
    setDetail(null);
    setConfirmRetire(false);
    setView('browse');
    setNotice({
      title: promoting ? 'Question promoted to bank' : 'Question approved',
      message: serverNoticeText(
        result,
        promoting
          ? 'The question is now reusable from your question bank.'
          : 'The question is now in your question bank.',
      ),
    });
    refreshQuestions();
  }

  async function retireDetail(): Promise<void> {
    if (detail === null) return;
    const result = await runAction(
      {
        kind: 'retire',
        sessionId: panelSessionId,
        operationId: chatId('operation'),
        pin: pinOf(detail),
      },
      'retire',
    );
    if (!result) return;
    setDetail(null);
    setConfirmRetire(false);
    setView('browse');
    setNotice({
      title: 'Question retired',
      message: serverNoticeText(result, 'The question is no longer offered for practice.'),
    });
    refreshQuestions();
  }

  function startCreate(): void {
    setFormErrors({});
    setEditingPin(null);
    setEditDraft(null);
    setRequireSource(false);
    changeView('create');
  }

  function startEdit(): void {
    if (detail === null) return;
    setEditDraft(formFromPreview(detail));
    setEditingPin(pinOf(detail));
    setRequireSource(detail.origin === 'sourced');
    setFormErrors({});
    setConfirmRetire(false);
    changeView('edit');
  }

  function updateDraft(patch: Partial<ExerciseFormState>): void {
    if (editingPin !== null) {
      setEditDraft((current) => (current === null ? current : { ...current, ...patch }));
    } else {
      setNewDraft((current) => ({ ...current, ...patch }));
    }
    setFormErrors((current) => {
      const next = { ...current };
      for (const field of Object.keys(patch) as ExerciseFormField[]) delete next[field];
      if (patch.options !== undefined || patch.key !== undefined || patch.format !== undefined) {
        delete next.options;
        delete next.key;
      }
      return next;
    });
  }

  async function submitForm(): Promise<void> {
    const editing = editingPin;
    const form = editing !== null ? editDraft : newDraft;
    if (form === null) return;
    const validation = validateExerciseForm(form, {
      requireSource: editing !== null && requireSource,
    });
    if (validation.draft === null) {
      setFormErrors(validation.errors);
      setNotice(null);
      return;
    }
    setFormErrors({});
    const base = { sessionId: panelSessionId, operationId: chatId('operation') };
    const result = await runAction(
      editing !== null
        ? { kind: 'save', ...base, draft: validation.draft, pin: editing }
        : { kind: 'save', ...base, draft: validation.draft },
      'save',
    );
    if (!result) return;
    if (editing !== null) {
      setEditingPin(null);
      setEditDraft(null);
      setNotice({
        title: 'Question updated',
        message: serverNoticeText(result, 'The question is in your question bank.'),
      });
    } else {
      setNewDraft(emptyExerciseForm());
      setNotice({
        title: 'Question saved',
        message: serverNoticeText(result, 'The question is in your question bank.'),
      });
    }
    setView('browse');
    refreshQuestions();
  }

  function updateGenerateForm(patch: Partial<GenerateFormState>): void {
    setGenerateForm((current) => ({ ...current, ...patch }));
    setGenerateErrors((current) => {
      const next = { ...current };
      if (patch.conceptId !== undefined) delete next.conceptId;
      if (patch.mode !== undefined) delete next.mode;
      if (patch.count !== undefined || patch.oneOff !== undefined) delete next.count;
      return next;
    });
  }

  const generateCount = parseGenerationCount(generateForm.count, generateForm.oneOff);
  const generateCountError =
    generateForm.count.trim().length === 0 || generateCount.error !== null
      ? generateCount.error
      : null;

  async function submitGeneration(): Promise<void> {
    if (!generateConsent || !tutorEnabled || modelId === undefined) return;
    const count = parseGenerationCount(generateForm.count, generateForm.oneOff);
    const errors: GenerateFormErrors = {};
    if (generateForm.conceptId.trim().length === 0) errors.conceptId = 'Choose a concept.';
    if (count.error !== null) errors.count = count.error;
    if (Object.keys(errors).length > 0 || count.value === null) {
      setGenerateErrors(errors);
      return;
    }
    setGenerateErrors({});
    const result = await runAction(
      {
        kind: 'generate',
        sessionId: panelSessionId,
        operationId: chatId('operation'),
        conceptId: generateForm.conceptId.trim(),
        mode: generateForm.mode,
        modelId,
        count: count.value,
        oneOff: generateForm.oneOff,
        consent: true,
      },
      'generate',
    );
    setGenerateConsent(false);
    if (!result) return;
    if (result.job !== undefined) {
      setJob(result.job);
      if (result.notice !== undefined && result.notice.trim().length > 0) {
        setNotice({ title: 'Question bank notice', message: boundedExerciseNotice(result.notice) });
      } else {
        setNotice(null);
      }
      setError(null);
      setView('job');
      return;
    }
    if (result.notice !== undefined && result.notice.trim().length > 0) {
      setNotice({ title: 'Question bank notice', message: boundedExerciseNotice(result.notice) });
    } else {
      setError('The daemon did not return a generation job.');
    }
  }

  async function checkJobStatus(): Promise<void> {
    if (job === null) return;
    const result = await runAction(
      {
        kind: 'job',
        sessionId: panelSessionId,
        operationId: chatId('operation'),
        jobId: job.jobId,
      },
      'job',
    );
    if (!result) return;
    if (result.job !== undefined) setJob(result.job);
    if (result.notice !== undefined && result.notice.trim().length > 0) {
      setNotice({ title: 'Question bank notice', message: boundedExerciseNotice(result.notice) });
    }
  }

  async function cancelJob(): Promise<void> {
    if (job === null) return;
    const result = await runAction(
      {
        kind: 'cancelJob',
        sessionId: panelSessionId,
        operationId: chatId('operation'),
        jobId: job.jobId,
      },
      'cancelJob',
    );
    if (!result) return;
    if (result.job !== undefined) {
      setJob(result.job);
    } else {
      setJob({ ...job, status: 'cancelled' });
    }
    if (result.notice !== undefined && result.notice.trim().length > 0) {
      setNotice({ title: 'Question bank notice', message: boundedExerciseNotice(result.notice) });
    }
  }

  function reviewGeneratedQuestions(): void {
    changeView('browse');
    refreshQuestions();
  }

  function restartGeneration(): void {
    setGenerateConsent(false);
    setGenerateErrors({});
    changeView('generate');
  }

  async function startPractice(guided: boolean): Promise<void> {
    const practiceMode: ExerciseMode | undefined =
      practiceForm.mode === '' ? undefined : practiceForm.mode;
    const result = await runAction(
      {
        kind: 'start',
        sessionId: panelSessionId,
        operationId: chatId('operation'),
        ...(practiceForm.conceptId.length > 0 ? { conceptId: practiceForm.conceptId } : {}),
        ...(practiceMode !== undefined ? { mode: practiceMode } : {}),
        guided,
        repeat: practiceForm.repeat,
      },
      guided ? 'start-guided' : 'start',
    );
    if (!result) return;
    if (result.step !== undefined) {
      setOpen(false);
      routeToSession(result.step.sessionId);
      return;
    }
    if (result.notice !== undefined && result.notice.trim().length > 0) {
      setNotice({ title: 'Question bank notice', message: boundedExerciseNotice(result.notice) });
    }
  }

  async function startTest(): Promise<void> {
    const parsed = parseTestCount(testForm.count);
    if (parsed.error !== null || parsed.value === null) {
      setTestError(
        parsed.error ??
          `Enter a whole number between ${EXERCISE_TEST_COUNT_MIN} and ${EXERCISE_TEST_COUNT_MAX}.`,
      );
      return;
    }
    setTestError(null);
    const result = await runAction(
      {
        kind: 'test',
        sessionId: panelSessionId,
        operationId: chatId('operation'),
        count: parsed.value,
        ...(testForm.conceptId.length > 0 ? { conceptId: testForm.conceptId } : {}),
        repeat: testForm.repeat,
      },
      'test',
    );
    if (!result) return;
    if (result.step !== undefined) {
      setOpen(false);
      routeToSession(result.step.sessionId);
      return;
    }
    if (result.notice !== undefined && result.notice.trim().length > 0) {
      setNotice({ title: 'Question bank notice', message: boundedExerciseNotice(result.notice) });
    }
  }

  function changeConceptFilter(value: string): void {
    setConceptFilter(value);
    loadedFor.current = null;
  }

  function loadMore(): void {
    if (before === undefined) return;
    loadedFor.current = listKey;
    void loadQuestions({ reset: false, conceptId: conceptFilter, before });
  }

  function selectPracticeForm(patch: Partial<PracticeFormState>): void {
    setPracticeForm((current) => ({ ...current, ...patch }));
    setError(null);
  }

  function selectTestForm(patch: Partial<TestFormState>): void {
    setTestForm((current) => ({ ...current, ...patch }));
    if (patch.count !== undefined) setTestError(null);
    setError(null);
  }

  function renderContent(): ReactElement {
    let content: ReactElement;
    if (view === 'create' || view === 'edit') {
      const editing = view === 'edit';
      const form = editing ? (editDraft ?? emptyExerciseForm()) : newDraft;
      content = (
        <FormView
          mode={editing ? 'edit' : 'create'}
          form={form}
          errors={formErrors}
          conceptOptions={requiredConceptOptions}
          busy={busy}
          locked={locked}
          onChange={updateDraft}
          onSubmit={() => void submitForm()}
          onCancel={() => {
            setEditingPin(null);
            setEditDraft(null);
            setFormErrors({});
            changeView('browse');
          }}
        />
      );
    } else if (view === 'detail' && detail !== null) {
      content = (
        <DetailView
          preview={detail}
          conceptTitle={conceptTitle(detail.conceptId)}
          busy={busy}
          locked={locked}
          confirmRetire={confirmRetire}
          onBack={() => changeView('browse')}
          onEdit={startEdit}
          onApprove={() => void approveDetail()}
          onRetire={() => setConfirmRetire(true)}
          onConfirmRetire={() => void retireDetail()}
          onCancelRetire={() => setConfirmRetire(false)}
          onStartPinned={() => void startPinned(detail, detail.exposed)}
        />
      );
    } else if (view === 'generate') {
      content = (
        <GenerateView
          form={generateForm}
          consent={generateConsent}
          errors={generateErrors}
          countError={generateCountError}
          conceptOptions={requiredConceptOptions}
          modelId={modelId}
          modelLabel={modelLabel}
          tutorEnabled={tutorEnabled}
          tutorLoading={tutorLoading}
          busy={busy}
          locked={locked}
          onChange={updateGenerateForm}
          onConsentChange={setGenerateConsent}
          onSubmit={() => void submitGeneration()}
          onCancel={() => {
            setGenerateConsent(false);
            changeView('browse');
          }}
        />
      );
    } else if (view === 'job') {
      content = (
        <JobView
          job={job}
          busy={busy}
          locked={locked}
          onCheckStatus={() => void checkJobStatus()}
          onCancelJob={() => void cancelJob()}
          onOpenPin={(pin) => void openOneOffPin(pin)}
          onReviewQuestions={reviewGeneratedQuestions}
          onRestartGeneration={restartGeneration}
          onBack={() => changeView('browse')}
        />
      );
    } else if (view === 'practice') {
      content = (
        <PracticeView
          form={practiceForm}
          conceptOptions={conceptOptions}
          busy={busy}
          locked={locked}
          onChange={selectPracticeForm}
          onStart={(guided) => void startPractice(guided)}
          onCancel={() => changeView('browse')}
        />
      );
    } else if (view === 'test') {
      content = (
        <TestView
          form={testForm}
          countError={testError}
          scopeSummary={testScopeSummary(
            testForm.count,
            testForm.conceptId.length > 0 ? conceptTitle(testForm.conceptId) : null,
            testForm.repeat,
          )}
          conceptOptions={conceptOptions}
          busy={busy}
          locked={locked}
          onChange={selectTestForm}
          onSubmit={() => void startTest()}
          onCancel={() => {
            setTestError(null);
            changeView('browse');
          }}
        />
      );
    } else {
      content = (
        <BrowseView
          questions={questions}
          job={job}
          before={before}
          conceptFilter={conceptFilter}
          conceptOptions={conceptOptions}
          conceptTitle={conceptTitle}
          busy={busy}
          locked={locked}
          onConceptFilterChange={changeConceptFilter}
          onRefresh={() => refreshQuestions()}
          onLoadMore={loadMore}
          onCreate={startCreate}
          onGenerate={() => changeView('generate')}
          onPractice={() => changeView('practice')}
          onTest={() => changeView('test')}
          onJobs={() => changeView('job')}
          onInspect={(summary) => void inspectSummary(summary)}
          onStartPinned={(summary, repeat) => void startPinned(summary, repeat)}
        />
      );
    }
    return content;
  }

  return (
    <View testID="exercise-bank-root">
      <Inline gap={2}>
        <Button variant="outline" size="sm" onPress={openPanel} testID="exercise-bank-trigger">
          Question bank
        </Button>
      </Inline>
      <AdaptiveModalSheet open={open} title="Question bank" onClose={closePanel}>
        <View testID="exercise-bank-panel">
          <Stack gap={3}>
            {!ready ? (
              <Alert
                title="Question bank unavailable"
                message="Reconnect to the daemon to use the question bank."
              />
            ) : null}
            {notice !== null ? <Alert title={notice.title} message={notice.message} /> : null}
            {error !== null ? <Alert title="Question bank error" message={error} /> : null}
            {renderContent()}
          </Stack>
        </View>
      </AdaptiveModalSheet>
    </View>
  );
});
