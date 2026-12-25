// New file (not derived from Paseo): shared endpoint/token form and connection status for every
// learning destination. Credentials stay in memory and the token clears on handoff.

import { observer } from 'mobx-react-lite';
import {
  Alert,
  Button,
  EmptyState,
  Field,
  Inline,
  LoadingState,
  Pane,
  Stack,
  StatusBadge,
  Text,
} from '@ophinion/ui';
import type { PracticeConnectionStatus } from '../practice/connection';
import { connectionPresentation, desktopConnectionPresentation } from './connection-presentation';

export {
  connectionPresentation,
  desktopConnectionPresentation,
  type ConnectionPresentation,
  type DesktopConnectionView,
} from './connection-presentation';

export interface ConnectionPanelModel {
  readonly desktop: boolean;
  readonly connectionStatus: PracticeConnectionStatus;
  readonly connectionError: string | null;
  readonly connectError: string | null;
  readonly connecting: boolean;
  readonly writeInFlight: boolean;
  readonly endpointDraft: string;
  readonly tokenDraft: string;
  setEndpointDraft(value: string): void;
  setTokenDraft(value: string): void;
  connect(): void;
}

export interface ConnectionPanelProps {
  readonly model: ConnectionPanelModel;
  readonly focusHeading: boolean;
  readonly description: string;
}

export const ConnectionPanel = observer(function ConnectionPanel({
  model,
  focusHeading,
  description,
}: ConnectionPanelProps) {
  const badge = connectionPresentation(model.connectionStatus);
  const busy = model.connecting || model.connectionStatus === 'connecting';
  const failure = model.connectError ?? model.connectionError;

  if (model.desktop) {
    const view = desktopConnectionPresentation(model.connectionStatus, failure);
    return (
      <Pane scroll>
        <Stack gap={5}>
          <Stack gap={2}>
            <Text variant="title" focusOnMount={focusHeading}>
              Desktop daemon connection
            </Text>
            <Inline gap={2}>
              <StatusBadge label={badge.label} tone={badge.tone} />
            </Inline>
            <Text muted measure>
              {description}
            </Text>
          </Stack>
          {view.loadingLabel !== null ? <LoadingState label={view.loadingLabel} /> : null}
          {view.alertTitle !== null && view.alertMessage !== null ? (
            <Alert title={view.alertTitle} message={view.alertMessage} />
          ) : null}
          {view.emptyTitle !== null && view.emptyMessage !== null ? (
            <EmptyState title={view.emptyTitle} message={view.emptyMessage} />
          ) : null}
          <Text variant="caption" muted>
            The desktop host connects this window automatically. The connection stays open until the
            window closes.
          </Text>
        </Stack>
      </Pane>
    );
  }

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
            {description}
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
            onPress={() => model.connect()}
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
