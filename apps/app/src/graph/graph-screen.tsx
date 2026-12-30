// New file (not derived from Paseo): provider-free graph editing destination inside the shell.

import { useEffect, useRef, useState } from 'react';
import { observer } from 'mobx-react-lite';
import type { MasteryState } from '@ophinion/protocol/learning/descriptor';
import {
  AdaptiveModalSheet,
  Alert,
  Button,
  Checkbox,
  EmptyState,
  Field,
  Inline,
  LoadingState,
  Pane,
  PressRow,
  SearchField,
  Section,
  ShellTopBar,
  Stack,
  StatusBadge,
  Text,
  useMessages,
  type MessageId,
  type Translate,
} from '@ophinion/ui';

import { ConnectionPanel, connectionPresentation } from '../learning/connection-panel';
import { useLearningConnection } from '../learning/connection-provider';
import { useShellModel } from '../shell/context';
import { GraphModel, PREREQUISITE_SAVE_RECONCILE_MESSAGE, type GraphTopicGroup } from './model';

const MASTERY_MESSAGES: Record<MasteryState, MessageId> = {
  unseen: 'masteryUnseen',
  learning: 'masteryLearning',
  reviewing: 'masteryReviewing',
  mastered: 'masteryMastered',
};

function prerequisiteLabel(
  model: GraphModel,
  prerequisiteIds: readonly string[],
  t: Translate,
): string {
  if (prerequisiteIds.length === 0) return t('noneOption');
  const titles = model.conceptTitles;
  return prerequisiteIds.map((id) => titles.get(id) ?? t('missingConcept')).join(', ');
}

const GraphFailedPane = observer(function GraphFailedPane({
  model,
}: {
  readonly model: GraphModel;
}) {
  const t = useMessages();
  const badge = connectionPresentation(model.connectionStatus, t);
  const message = model.snapshotError ?? model.refreshError ?? t('tryRefreshGraph');
  return (
    <Pane scroll>
      <Stack gap={4}>
        <Text key="graph:failed" variant="title" focusOnMount>
          {t('graphUnavailable')}
        </Text>
        <Inline gap={2}>
          <StatusBadge label={badge.label} tone={badge.tone} />
        </Inline>
        <Alert title={t('graphUnavailable')} message={message} />
        <Inline gap={2}>
          <Button
            variant="accent"
            onPress={() => void model.retryRefresh()}
            busy={model.refreshing}
            disabled={model.refreshing}
          >
            {t('retryRefresh')}
          </Button>
        </Inline>
      </Stack>
    </Pane>
  );
});

const GraphTopicSection = observer(function GraphTopicSection({
  model,
  group,
}: {
  readonly model: GraphModel;
  readonly group: GraphTopicGroup;
}) {
  const t = useMessages();
  return (
    <Section title={group.topic}>
      <Stack gap={3}>
        {group.concepts.map((concept) => (
          <Stack key={concept.id} gap={1}>
            <PressRow
              wrap
              label={concept.title}
              selected={model.editingId === concept.id}
              disabled={model.busy}
              onPress={() => {
                model.openEdit(concept.id);
              }}
            />
            <Text variant="caption" muted>
              {t('masteryPrerequisites', {
                mastery: t(MASTERY_MESSAGES[concept.mastery]),
                prerequisites: prerequisiteLabel(model, concept.prerequisites, t),
              })}
            </Text>
          </Stack>
        ))}
      </Stack>
    </Section>
  );
});

const GraphListPane = observer(function GraphListPane({ model }: { readonly model: GraphModel }) {
  const t = useMessages();
  const badge = connectionPresentation(model.connectionStatus, t);
  const refreshFailed = model.refreshError !== null;

  if (model.emptyGraph) {
    return (
      <Pane scroll>
        <Stack gap={5}>
          <Text variant="title" focusOnMount>
            {t('graphNoConceptsTitle')}
          </Text>
          <Inline gap={2}>
            <StatusBadge label={badge.label} tone={badge.tone} />
          </Inline>
          <Text muted measure>
            {t('graphNoConceptsHelp')}
          </Text>
          {model.connectionStatus === 'reconnecting' ? (
            <Alert title={t('reconnecting')} message={t('showLastConfirmedGraph')} />
          ) : null}
          {refreshFailed ? (
            <Stack gap={2}>
              <Alert
                title={t('graphCouldNotRefresh')}
                message={model.refreshError ?? t('tryRefreshGraph')}
              />
              <Inline gap={2}>
                <Button
                  variant="outline"
                  onPress={() => void model.retryRefresh()}
                  busy={model.refreshing}
                  disabled={model.refreshing}
                >
                  {t('retryRefresh')}
                </Button>
              </Inline>
            </Stack>
          ) : null}
          <Inline gap={2}>
            <Button variant="accent" onPress={model.openCreate} disabled={!model.canWrite}>
              {t('newConcept')}
            </Button>
          </Inline>
        </Stack>
      </Pane>
    );
  }

  return (
    <Pane scroll>
      <Stack gap={5}>
        <Stack gap={2}>
          <Text key="graph:ready" variant="title" focusOnMount>
            {t('yourGraph')}
          </Text>
          <Text muted measure>
            {t('graphHelp')}
          </Text>
        </Stack>
        <Inline gap={2}>
          <StatusBadge label={badge.label} tone={badge.tone} />
          <Button variant="accent" onPress={model.openCreate} disabled={!model.canWrite}>
            {t('newConcept')}
          </Button>
          <Button
            variant="outline"
            onPress={() => void model.refresh()}
            busy={model.refreshing}
            disabled={model.refreshing || model.connectionStatus !== 'ready'}
          >
            {t('refreshGraph')}
          </Button>
          {model.refreshing ? <StatusBadge label={t('refreshingGraph')} tone="warning" /> : null}
        </Inline>
        <SearchField
          label={t('searchGraph')}
          value={model.search}
          onChangeText={model.setSearch}
          placeholder={t('searchConcepts')}
        />
        {model.connectionStatus === 'reconnecting' ? (
          <Alert title={t('reconnecting')} message={t('showLastConfirmedGraph')} />
        ) : null}
        {refreshFailed ? (
          <Stack gap={2}>
            <Alert
              title={t('graphCouldNotRefresh')}
              message={model.refreshError ?? t('tryRefreshGraph')}
            />
            <Inline gap={2}>
              <Button
                variant="outline"
                onPress={() => void model.retryRefresh()}
                busy={model.refreshing}
                disabled={model.refreshing}
              >
                {t('retryRefresh')}
              </Button>
            </Inline>
          </Stack>
        ) : null}
        {model.searchResultsEmpty ? (
          <EmptyState title={t('noMatchingConcepts')} message={t('noMatchingConceptsMessage')} />
        ) : (
          model.groups.map((group) => (
            <GraphTopicSection key={group.topic} model={model} group={group} />
          ))
        )}
      </Stack>
    </Pane>
  );
});

const EditStatusRow = observer(function EditStatusRow({ model }: { readonly model: GraphModel }) {
  const t = useMessages();
  const badge = connectionPresentation(model.connectionStatus, t);
  return (
    <Inline gap={2}>
      <StatusBadge label={badge.label} tone={badge.tone} />
      {model.savingConcept ? <StatusBadge label={t('saving')} tone="warning" /> : null}
      {model.refreshing ? <StatusBadge label={t('refreshingGraph')} tone="warning" /> : null}
    </Inline>
  );
});

const SavedRefreshAlert = observer(function SavedRefreshAlert({
  model,
  message,
}: {
  readonly model: GraphModel;
  readonly message: string;
}) {
  const t = useMessages();
  return (
    <>
      <Text key="saved:refresh-failed" variant="title" focusOnMount>
        {t('conceptSavedGraphNotRefreshed')}
      </Text>
      <Alert title={t('conceptSavedGraphNotRefreshed')} message={message} />
      <Inline gap={2}>
        <Button
          variant="outline"
          onPress={() => void model.retryRefresh()}
          busy={model.refreshing}
          disabled={model.refreshing}
        >
          {t('retryRefresh')}
        </Button>
      </Inline>
    </>
  );
});

const WriteErrorAlert = observer(function WriteErrorAlert({
  model,
}: {
  readonly model: GraphModel;
}) {
  const t = useMessages();
  if (model.writeError === null) return null;
  const uncertain = model.writeErrorKind === 'uncertain';
  const heading = t(uncertain ? 'conceptSaveUncertain' : 'conceptNotSaved');
  return (
    <>
      <Text key={`concept-error:${model.writeError}`} variant="title" focusOnMount>
        {heading}
      </Text>
      <Alert title={heading} message={model.writeError} />
      {uncertain ? (
        <Inline gap={2}>
          <Button
            variant="outline"
            onPress={() => void model.retryRefresh()}
            busy={model.refreshing}
            disabled={model.refreshing}
          >
            {t('retryRefresh')}
          </Button>
        </Inline>
      ) : null}
    </>
  );
});

const RefreshFailureAlert = observer(function RefreshFailureAlert({
  model,
  message,
}: {
  readonly model: GraphModel;
  readonly message: string;
}) {
  const t = useMessages();
  return (
    <Stack gap={2}>
      <Alert title={t('graphCouldNotRefresh')} message={message} />
      <Inline gap={2}>
        <Button
          variant="outline"
          onPress={() => void model.retryRefresh()}
          busy={model.refreshing}
          disabled={model.refreshing}
        >
          {t('retryRefresh')}
        </Button>
      </Inline>
    </Stack>
  );
});

const EditAlerts = observer(function EditAlerts({ model }: { readonly model: GraphModel }) {
  const t = useMessages();
  const refreshFailed = model.refreshError !== null;
  const savedRefreshFailed = model.savedRefreshPending && !model.refreshing && refreshFailed;
  const refreshMessage = model.refreshError ?? t('tryRefreshGraph');
  return (
    <>
      <EditStatusRow model={model} />
      {model.connectionStatus === 'reconnecting' ? (
        <Alert title={t('reconnecting')} message={t('reconnectBeforeSaving')} />
      ) : null}
      {savedRefreshFailed ? <SavedRefreshAlert model={model} message={refreshMessage} /> : null}
      <WriteErrorAlert model={model} />
      {!savedRefreshFailed && refreshFailed ? (
        <RefreshFailureAlert model={model} message={refreshMessage} />
      ) : null}
    </>
  );
});

const PrerequisiteEditor = observer(function PrerequisiteEditor({
  model,
}: {
  readonly model: GraphModel;
}) {
  const t = useMessages();
  const error = model.prerequisiteError;
  const errorHeading = t(
    error === PREREQUISITE_SAVE_RECONCILE_MESSAGE
      ? 'prerequisitesSaveUncertain'
      : 'prerequisitesNotSaved',
  );
  const noOtherConcepts = model.concepts.length <= 1;
  const hasOptions =
    model.missingPrerequisiteIds.length > 0 || model.prerequisiteOptions.length > 0;
  return (
    <Section title={t('prerequisitesSection')}>
      <Stack gap={3}>
        <Text muted measure>
          {t('prerequisiteHelp')}
        </Text>
        <SearchField
          label={t('searchConcepts')}
          value={model.prerequisiteSearch}
          onChangeText={model.setPrerequisiteSearch}
          placeholder={t('searchConcepts')}
        />
        {error ? (
          <>
            <Text key={`prerequisite-error:${error}`} variant="title" focusOnMount>
              {errorHeading}
            </Text>
            <Alert title={t('prerequisitesNotSaved')} message={error} />
          </>
        ) : null}
        {!hasOptions ? (
          <Text muted measure>
            {t(noOtherConcepts ? 'addAnotherConceptPrereq' : 'noOtherConceptsMatch')}
          </Text>
        ) : (
          <Stack gap={2}>
            {model.missingPrerequisiteIds.map((id) => (
              <Checkbox
                key={id}
                label={t('missingConceptWithId', { id })}
                description={t('removedFromGraphUncheck')}
                checked
                onCheckedChange={() => model.togglePrerequisite(id)}
                disabled={model.busy}
              />
            ))}
            {model.prerequisiteOptions.map((concept) => (
              <Checkbox
                key={concept.id}
                label={concept.title}
                description={`${t(MASTERY_MESSAGES[concept.mastery])} · ${concept.topic}`}
                checked={model.isPrerequisiteSelected(concept.id)}
                onCheckedChange={() => model.togglePrerequisite(concept.id)}
                disabled={model.busy}
              />
            ))}
          </Stack>
        )}
        <Inline gap={2}>
          <Button
            variant="outline"
            onPress={() => void model.savePrerequisites()}
            busy={model.savingPrerequisites}
            disabled={!model.canWrite}
          >
            {t('savePrerequisites')}
          </Button>
        </Inline>
      </Stack>
    </Section>
  );
});

const EditFormContent = observer(function EditFormContent({
  model,
}: {
  readonly model: GraphModel;
}) {
  const t = useMessages();
  const editing = !model.creating && model.editingId !== null;
  return (
    <Stack gap={5}>
      <EditAlerts model={model} />
      <Stack gap={3}>
        <Field
          label={t('conceptTitleLabel')}
          value={model.draftTitle}
          onChangeText={model.updateDraftTitle}
          error={model.draftTitleError}
        />
        <Field
          label={t('descriptionOptional')}
          multiline
          value={model.draftDescription}
          onChangeText={model.updateDraftDescription}
          error={model.draftDescriptionError}
        />
        <Field
          label={t('topicOptional')}
          value={model.draftTopic}
          onChangeText={model.updateDraftTopic}
          placeholder={t('generalPlaceholder')}
          error={model.draftTopicError}
        />
      </Stack>
      {editing ? (
        <>
          <PrerequisiteEditor model={model} />
          <Inline gap={2}>
            <Button
              variant="outline"
              onPress={() => {
                if (model.editingId !== null) model.requestRemove(model.editingId);
              }}
              disabled={!model.canWrite}
            >
              {t('removeConcept')}
            </Button>
          </Inline>
        </>
      ) : null}
      <Text variant="caption" muted>
        {t('graphChangesConfirmed')}
      </Text>
    </Stack>
  );
});

const RemoveConfirmContent = observer(function RemoveConfirmContent({
  model,
}: {
  readonly model: GraphModel;
}) {
  const t = useMessages();
  const concept = model.editingConcept;
  const name = concept?.title ?? t('thisConcept');
  return (
    <Stack gap={5}>
      <Text variant="title" focusOnMount>
        {t('removeConceptTitle')}
      </Text>
      <Text muted measure>
        {t('removeConceptBody', { name })}
      </Text>
      {model.removeDependents.length > 0 ? (
        <Text muted measure>
          {t('removeDependents', {
            list: model.removeDependents.map((concept) => concept.title).join(', '),
          })}
        </Text>
      ) : null}
      {model.removeError ? (
        <>
          <Text key={`remove-error:${model.removeError}`} variant="title" focusOnMount>
            {t('removalNotConfirmed')}
          </Text>
          <Alert title={t('removalNotConfirmed')} message={model.removeError} />
        </>
      ) : null}
      {model.removalUncertain && model.refreshError !== null ? (
        <Inline gap={2}>
          <Button
            variant="outline"
            onPress={() => void model.retryRefresh()}
            busy={model.refreshing}
            disabled={model.refreshing}
          >
            {t('retryRefresh')}
          </Button>
        </Inline>
      ) : null}
      <Inline gap={2}>
        <Button variant="quiet" onPress={model.cancelRemove} disabled={model.busy}>
          {t('cancel')}
        </Button>
        <Button
          variant="accent"
          onPress={() => void model.confirmRemove()}
          busy={model.removing}
          disabled={!model.canWrite}
        >
          {t('confirmRemove')}
        </Button>
      </Inline>
    </Stack>
  );
});

const UnavailableContent = observer(function UnavailableContent({
  model,
}: {
  readonly model: GraphModel;
}) {
  const t = useMessages();
  return (
    <Stack gap={5}>
      <Text variant="title" focusOnMount>
        {t('conceptUnavailable')}
      </Text>
      <Text muted measure>
        {t('conceptUnavailableHelp')}
      </Text>
      <Inline gap={2}>
        <Button variant="outline" onPress={model.closeEditor} disabled={model.busy}>
          {t('returnToGraph')}
        </Button>
      </Inline>
    </Stack>
  );
});

const EditSheet = observer(function EditSheet({ model }: { readonly model: GraphModel }) {
  const t = useMessages();
  const open = model.editorOpen;
  const title = t(model.creating ? 'newConcept' : 'editConcept');
  const editingForm = !model.editUnavailable && model.removeConfirmId === null;
  let sheetContent = <EditFormContent model={model} />;
  if (model.editUnavailable) sheetContent = <UnavailableContent model={model} />;
  else if (model.removeConfirmId !== null) sheetContent = <RemoveConfirmContent model={model} />;
  const footer = editingForm ? (
    <Inline gap={2}>
      <Button variant="quiet" onPress={model.closeEditor} disabled={model.busy}>
        {t('cancel')}
      </Button>
      <Button
        onPress={() => void model.saveConcept()}
        busy={model.savingConcept}
        disabled={!model.canWrite}
      >
        {t(model.creating ? 'saveConcept' : 'saveChanges')}
      </Button>
    </Inline>
  ) : undefined;

  return (
    <AdaptiveModalSheet
      open={open}
      title={title}
      onClose={model.closeEditor}
      dismissible={!model.busy}
      footer={footer}
      snapPoints={['75%', '92%']}
    >
      {sheetContent}
    </AdaptiveModalSheet>
  );
});

const GraphContent = observer(function GraphContent({ model }: { readonly model: GraphModel }) {
  const t = useMessages();
  const badge = connectionPresentation(model.connectionStatus, t);
  if (model.snapshot === 'loading') {
    return (
      <Pane>
        <Stack gap={4} fill>
          <Stack gap={2}>
            <Text variant="title" focusOnMount>
              {t('loadingYourGraph')}
            </Text>
            <Inline gap={2}>
              <StatusBadge label={badge.label} tone={badge.tone} />
            </Inline>
          </Stack>
          {model.connectionStatus === 'reconnecting' ? (
            <Alert title={t('reconnecting')} message={t('waitingDaemon')} />
          ) : null}
          <LoadingState label={t('loadingGraph')} />
        </Stack>
      </Pane>
    );
  }
  if (model.snapshot === 'failed') return <GraphFailedPane model={model} />;
  return <GraphListPane model={model} />;
});

export const GraphScreen = observer(function GraphScreen() {
  const connection = useLearningConnection();
  const shell = useShellModel();
  const t = useMessages();
  const [model] = useState(() => new GraphModel(connection));
  const connected = model.connectionStatus === 'ready' || model.connectionStatus === 'reconnecting';
  const showDisconnect =
    !model.desktop &&
    (model.connectionStatus === 'connecting' ||
      model.connectionStatus === 'ready' ||
      model.connectionStatus === 'reconnecting');
  const seenConnectedRef = useRef(false);

  useEffect(() => {
    model.start();
    return () => {
      model.dispose();
    };
  }, [model]);

  useEffect(() => {
    if (connected) seenConnectedRef.current = true;
  }, [connected]);

  return (
    <Stack gap={0} fill>
      <ShellTopBar
        title={t('graph')}
        sidebarOpen={shell.sidebarOpen}
        onToggleSidebar={shell.toggleSidebar}
        actions={
          showDisconnect ? (
            <Button size="sm" variant="outline" onPress={model.disconnect} disabled={model.busy}>
              {t('disconnect')}
            </Button>
          ) : undefined
        }
      />
      {connected && model.connectError !== null ? (
        <Pane padding={3} fill={false}>
          <Alert title={t('disconnectRefused')} message={model.connectError} />
        </Pane>
      ) : null}
      {connected ? (
        <GraphContent model={model} />
      ) : (
        <ConnectionPanel
          model={model}
          focusHeading={seenConnectedRef.current}
          description={t('graphEditsDescription')}
        />
      )}
      <EditSheet model={model} />
    </Stack>
  );
});
