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
} from '@ophinion/ui';

import { ConnectionPanel, connectionPresentation } from '../learning/connection-panel';
import { useLearningConnection } from '../learning/connection-provider';
import { useShellModel } from '../shell/context';
import { GraphModel, PREREQUISITE_SAVE_RECONCILE_MESSAGE, type GraphTopicGroup } from './model';

const MASTERY_LABELS: Record<MasteryState, string> = {
  unseen: 'Unseen',
  learning: 'Learning',
  reviewing: 'Reviewing',
  mastered: 'Mastered',
};

function prerequisiteLabel(model: GraphModel, prerequisiteIds: readonly string[]): string {
  if (prerequisiteIds.length === 0) return 'None';
  const titles = model.conceptTitles;
  return prerequisiteIds.map((id) => titles.get(id) ?? 'Missing concept').join(', ');
}

const GraphFailedPane = observer(function GraphFailedPane({
  model,
}: {
  readonly model: GraphModel;
}) {
  const badge = connectionPresentation(model.connectionStatus);
  const message = model.snapshotError ?? model.refreshError ?? 'Try refreshing the graph.';
  return (
    <Pane scroll>
      <Stack gap={4}>
        <Text key="graph:failed" variant="title" focusOnMount>
          Graph unavailable
        </Text>
        <Inline gap={2}>
          <StatusBadge label={badge.label} tone={badge.tone} />
        </Inline>
        <Alert title="Graph unavailable" message={message} />
        <Inline gap={2}>
          <Button
            variant="accent"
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

const GraphTopicSection = observer(function GraphTopicSection({
  model,
  group,
}: {
  readonly model: GraphModel;
  readonly group: GraphTopicGroup;
}) {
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
              {`Mastery: ${MASTERY_LABELS[concept.mastery]} · Prerequisites: ${prerequisiteLabel(
                model,
                concept.prerequisites,
              )}`}
            </Text>
          </Stack>
        ))}
      </Stack>
    </Section>
  );
});

const GraphListPane = observer(function GraphListPane({ model }: { readonly model: GraphModel }) {
  const badge = connectionPresentation(model.connectionStatus);
  const refreshFailed = model.refreshError !== null;

  if (model.emptyGraph) {
    return (
      <Pane scroll>
        <Stack gap={5}>
          <Text variant="title" focusOnMount>
            No concepts in your graph
          </Text>
          <Inline gap={2}>
            <StatusBadge label={badge.label} tone={badge.tone} />
          </Inline>
          <Text muted measure>
            Create your first concept to start building the learning graph. Concepts can be grouped
            by topic and linked with prerequisites.
          </Text>
          {model.connectionStatus === 'reconnecting' ? (
            <Alert
              title="Reconnecting"
              message="Showing the last confirmed graph while reconnecting."
            />
          ) : null}
          {refreshFailed ? (
            <Stack gap={2}>
              <Alert
                title="Graph could not refresh"
                message={model.refreshError ?? 'Try refreshing the graph.'}
              />
              <Inline gap={2}>
                <Button
                  variant="outline"
                  onPress={() => void model.retryRefresh()}
                  busy={model.refreshing}
                  disabled={model.refreshing}
                >
                  Retry refresh
                </Button>
              </Inline>
            </Stack>
          ) : null}
          <Inline gap={2}>
            <Button variant="accent" onPress={model.openCreate} disabled={!model.canWrite}>
              New concept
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
            Your graph
          </Text>
          <Text muted measure>
            Browse confirmed concepts grouped by topic. Edit a concept to change its details or
            prerequisites.
          </Text>
        </Stack>
        <Inline gap={2}>
          <StatusBadge label={badge.label} tone={badge.tone} />
          <Button variant="accent" onPress={model.openCreate} disabled={!model.canWrite}>
            New concept
          </Button>
          <Button
            variant="outline"
            onPress={() => void model.refresh()}
            busy={model.refreshing}
            disabled={model.refreshing || model.connectionStatus !== 'ready'}
          >
            Refresh graph
          </Button>
          {model.refreshing ? <StatusBadge label="Refreshing graph" tone="warning" /> : null}
        </Inline>
        <SearchField
          label="Search graph"
          value={model.search}
          onChangeText={model.setSearch}
          placeholder="Search concepts"
        />
        {model.connectionStatus === 'reconnecting' ? (
          <Alert
            title="Reconnecting"
            message="Showing the last confirmed graph while reconnecting."
          />
        ) : null}
        {refreshFailed ? (
          <Stack gap={2}>
            <Alert
              title="Graph could not refresh"
              message={model.refreshError ?? 'Try refreshing the graph.'}
            />
            <Inline gap={2}>
              <Button
                variant="outline"
                onPress={() => void model.retryRefresh()}
                busy={model.refreshing}
                disabled={model.refreshing}
              >
                Retry refresh
              </Button>
            </Inline>
          </Stack>
        ) : null}
        {model.searchResultsEmpty ? (
          <EmptyState
            title="No matching concepts"
            message="Try a different search term to find confirmed concepts."
          />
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
  const badge = connectionPresentation(model.connectionStatus);
  return (
    <Inline gap={2}>
      <StatusBadge label={badge.label} tone={badge.tone} />
      {model.savingConcept ? <StatusBadge label="Saving" tone="warning" /> : null}
      {model.refreshing ? <StatusBadge label="Refreshing graph" tone="warning" /> : null}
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
  return (
    <>
      <Text key="saved:refresh-failed" variant="title" focusOnMount>
        Concept saved, but the graph could not refresh
      </Text>
      <Alert title="Concept saved, but the graph could not refresh" message={message} />
      <Inline gap={2}>
        <Button
          variant="outline"
          onPress={() => void model.retryRefresh()}
          busy={model.refreshing}
          disabled={model.refreshing}
        >
          Retry refresh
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
  if (model.writeError === null) return null;
  const uncertain = model.writeErrorKind === 'uncertain';
  const heading = uncertain ? 'Concept save status uncertain' : 'Concept not saved';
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
            Retry refresh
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
  return (
    <Stack gap={2}>
      <Alert title="Graph could not refresh" message={message} />
      <Inline gap={2}>
        <Button
          variant="outline"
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

const EditAlerts = observer(function EditAlerts({ model }: { readonly model: GraphModel }) {
  const refreshFailed = model.refreshError !== null;
  const savedRefreshFailed = model.savedRefreshPending && !model.refreshing && refreshFailed;
  const refreshMessage = model.refreshError ?? 'Try refreshing the graph.';
  return (
    <>
      <EditStatusRow model={model} />
      {model.connectionStatus === 'reconnecting' ? (
        <Alert title="Reconnecting" message="Reconnect before saving changes." />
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
  const error = model.prerequisiteError;
  const errorHeading =
    error === PREREQUISITE_SAVE_RECONCILE_MESSAGE
      ? 'Prerequisite save status uncertain'
      : 'Prerequisites not saved';
  const noOtherConcepts = model.concepts.length <= 1;
  const hasOptions =
    model.missingPrerequisiteIds.length > 0 || model.prerequisiteOptions.length > 0;
  return (
    <Section title="Prerequisites">
      <Stack gap={3}>
        <Text muted measure>
          Choose concepts that must be mastered before this one.
        </Text>
        <SearchField
          label="Search concepts"
          value={model.prerequisiteSearch}
          onChangeText={model.setPrerequisiteSearch}
          placeholder="Search concepts"
        />
        {error ? (
          <>
            <Text key={`prerequisite-error:${error}`} variant="title" focusOnMount>
              {errorHeading}
            </Text>
            <Alert title="Prerequisites not saved" message={error} />
          </>
        ) : null}
        {!hasOptions ? (
          <Text muted measure>
            {noOtherConcepts
              ? 'Add another concept to link prerequisites.'
              : 'No other concepts match this search.'}
          </Text>
        ) : (
          <Stack gap={2}>
            {model.missingPrerequisiteIds.map((id) => (
              <Checkbox
                key={id}
                label={`Missing concept (${id})`}
                description="No longer in the graph. Uncheck to remove it from this selection."
                checked
                onCheckedChange={() => model.togglePrerequisite(id)}
                disabled={model.busy}
              />
            ))}
            {model.prerequisiteOptions.map((concept) => (
              <Checkbox
                key={concept.id}
                label={concept.title}
                description={`${MASTERY_LABELS[concept.mastery]} · ${concept.topic}`}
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
            Save prerequisites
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
  const editing = !model.creating && model.editingId !== null;
  return (
    <Stack gap={5}>
      <EditAlerts model={model} />
      <Stack gap={3}>
        <Field
          label="Concept title"
          value={model.draftTitle}
          onChangeText={model.updateDraftTitle}
          error={model.draftTitleError}
        />
        <Field
          label="Description (optional)"
          multiline
          value={model.draftDescription}
          onChangeText={model.updateDraftDescription}
          error={model.draftDescriptionError}
        />
        <Field
          label="Topic (optional)"
          value={model.draftTopic}
          onChangeText={model.updateDraftTopic}
          placeholder="general"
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
              Remove concept
            </Button>
          </Inline>
        </>
      ) : null}
      <Text variant="caption" muted>
        Changes are confirmed only after the daemon accepts them and the graph refreshes.
      </Text>
    </Stack>
  );
});

const RemoveConfirmContent = observer(function RemoveConfirmContent({
  model,
}: {
  readonly model: GraphModel;
}) {
  const concept = model.editingConcept;
  const name = concept?.title ?? 'this concept';
  return (
    <Stack gap={5}>
      <Text variant="title" focusOnMount>
        Remove concept?
      </Text>
      <Text muted measure>
        {`Remove ${name} from the graph? Other concepts that list it as a prerequisite must be updated first.`}
      </Text>
      {model.removeDependents.length > 0 ? (
        <Text muted measure>
          {`These concepts still depend on it: ${model.removeDependents
            .map((concept) => concept.title)
            .join(', ')}.`}
        </Text>
      ) : null}
      {model.removeError ? (
        <>
          <Text key={`remove-error:${model.removeError}`} variant="title" focusOnMount>
            Removal not confirmed
          </Text>
          <Alert title="Removal not confirmed" message={model.removeError} />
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
            Retry refresh
          </Button>
        </Inline>
      ) : null}
      <Inline gap={2}>
        <Button variant="quiet" onPress={model.cancelRemove} disabled={model.busy}>
          Cancel
        </Button>
        <Button
          variant="accent"
          onPress={() => void model.confirmRemove()}
          busy={model.removing}
          disabled={!model.canWrite}
        >
          Confirm remove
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
  return (
    <Stack gap={5}>
      <Text variant="title" focusOnMount>
        Concept unavailable
      </Text>
      <Text muted measure>
        This concept is no longer in the confirmed graph. Your unsaved draft is kept until you
        return to the concepts list.
      </Text>
      <Inline gap={2}>
        <Button variant="outline" onPress={model.closeEditor} disabled={model.busy}>
          Return to graph
        </Button>
      </Inline>
    </Stack>
  );
});

const EditSheet = observer(function EditSheet({ model }: { readonly model: GraphModel }) {
  const open = model.editorOpen;
  const title = model.creating ? 'New concept' : 'Edit concept';
  const editingForm = !model.editUnavailable && model.removeConfirmId === null;
  let sheetContent = <EditFormContent model={model} />;
  if (model.editUnavailable) sheetContent = <UnavailableContent model={model} />;
  else if (model.removeConfirmId !== null) sheetContent = <RemoveConfirmContent model={model} />;
  const footer = editingForm ? (
    <Inline gap={2}>
      <Button variant="quiet" onPress={model.closeEditor} disabled={model.busy}>
        Cancel
      </Button>
      <Button
        onPress={() => void model.saveConcept()}
        busy={model.savingConcept}
        disabled={!model.canWrite}
      >
        {model.creating ? 'Save concept' : 'Save changes'}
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
  const badge = connectionPresentation(model.connectionStatus);
  if (model.snapshot === 'loading') {
    return (
      <Pane>
        <Stack gap={4} fill>
          <Stack gap={2}>
            <Text variant="title" focusOnMount>
              Loading your graph
            </Text>
            <Inline gap={2}>
              <StatusBadge label={badge.label} tone={badge.tone} />
            </Inline>
          </Stack>
          {model.connectionStatus === 'reconnecting' ? (
            <Alert title="Reconnecting" message="Waiting for the daemon connection to return." />
          ) : null}
          <LoadingState label="Loading graph" />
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
        title="Graph"
        sidebarOpen={shell.sidebarOpen}
        onToggleSidebar={shell.toggleSidebar}
        actions={
          showDisconnect ? (
            <Button size="sm" variant="outline" onPress={model.disconnect} disabled={model.busy}>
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
        <GraphContent model={model} />
      ) : (
        <ConnectionPanel
          model={model}
          focusHeading={seenConnectedRef.current}
          description="Graph edits your concepts and prerequisites on the daemon."
        />
      )}
      <EditSheet model={model} />
    </Stack>
  );
});
