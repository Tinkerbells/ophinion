// New file (not derived from Paseo): Models connection, chat access and header states.

import { useEffect, useRef, useState } from 'react';
import { observer } from 'mobx-react-lite';
import { useRouter } from 'expo-router';
import {
  Alert,
  Button,
  EmptyState,
  Field,
  Inline,
  LoadingState,
  Stack,
  StatusBadge,
  Text,
  type FieldInputHandle,
} from '@ophinion/ui';

import {
  connectionPresentation,
  desktopConnectionPresentation,
} from '../../learning/connection-presentation';
import type { LlmSettingsModel } from '../../llm/model';
import { validateLlmConnection } from '../../llm/validation';

export interface ConnectionSectionProps {
  readonly model: LlmSettingsModel;
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- desktop and explicit connection states
export const ConnectionSection = observer(function ConnectionSection({
  model,
}: ConnectionSectionProps) {
  const router = useRouter();
  const endpointRef = useRef<FieldInputHandle | null>(null);
  const tokenRef = useRef<FieldInputHandle | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [endpointError, setEndpointError] = useState<string | null>(null);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const badge = connectionPresentation(model.connectionStatus);
  const busy = model.connecting || model.connectionStatus === 'connecting';
  const failure = validationError ?? model.connectError ?? model.connectionError;

  useEffect(() => {
    if (model.connectionStatus === 'ready') {
      setValidationError(null);
      setEndpointError(null);
      setTokenError(null);
    }
  }, [model.connectionStatus]);

  function connect(): void {
    const validation = validateLlmConnection(model.endpointDraft, model.tokenDraft);
    if (!validation.ok) {
      setValidationError(validation.message);
      if (/token/i.test(validation.message)) {
        setTokenError(validation.message);
        setEndpointError(null);
        tokenRef.current?.focus();
      } else {
        setEndpointError(validation.message);
        setTokenError(null);
        endpointRef.current?.focus();
      }
      return;
    }
    setValidationError(null);
    setEndpointError(null);
    setTokenError(null);
    model.connect();
  }

  const desktopView = model.desktop
    ? desktopConnectionPresentation(model.connectionStatus, failure)
    : null;
  const needsForm =
    !model.desktop &&
    model.connectionStatus !== 'ready' &&
    model.connectionStatus !== 'reconnecting';

  return (
    <Stack gap={4}>
      <Stack gap={2}>
        <Inline gap={2}>
          <Text variant="title">Model configuration</Text>
          <StatusBadge label={badge.label} tone={badge.tone} />
          <StatusBadge label={model.desktop ? 'Desktop bridge' : 'Session only'} />
          {model.chatAccess === 'missing' ? (
            <StatusBadge label="Chat access needed" tone="danger" />
          ) : null}
          {model.chatAccess === 'allowed' ? (
            <StatusBadge label="Chat allowed" tone="success" />
          ) : null}
        </Inline>
        <Text muted measure>
          {model.desktop
            ? 'The desktop host connects this window to the local daemon automatically. Manage providers, catalogs and the default route here.'
            : 'Connect to your daemon to manage providers, catalogs and the default route. Credentials stay in memory for this session.'}
        </Text>
        <Inline gap={2}>
          <Button variant="outline" onPress={() => router.navigate('/')}>
            Back to session workspace
          </Button>
          {!model.desktop &&
          (model.connectionStatus === 'ready' || model.connectionStatus === 'reconnecting') ? (
            <Button
              variant="quiet"
              onPress={() => model.disconnect()}
              disabled={model.providerBusy}
            >
              Disconnect
            </Button>
          ) : null}
        </Inline>
      </Stack>

      {model.desktop && desktopView !== null ? (
        <>
          {desktopView.loadingLabel !== null ? (
            <LoadingState label={desktopView.loadingLabel} />
          ) : null}
          {desktopView.alertTitle !== null && desktopView.alertMessage !== null ? (
            <Alert title={desktopView.alertTitle} message={desktopView.alertMessage} />
          ) : null}
          {desktopView.emptyTitle !== null && desktopView.emptyMessage !== null ? (
            <EmptyState title={desktopView.emptyTitle} message={desktopView.emptyMessage} />
          ) : null}
        </>
      ) : null}

      {needsForm ? (
        <Stack gap={3}>
          <Field
            label="Daemon endpoint"
            value={model.endpointDraft}
            onChangeText={(value) => {
              setValidationError(null);
              setEndpointError(null);
              model.setEndpointDraft(value);
            }}
            placeholder="ws://127.0.0.1:4317"
            error={endpointError}
            inputRef={endpointRef}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="next"
          />
          <Field
            label="Access token"
            secureTextEntry
            value={model.tokenDraft}
            onChangeText={(value) => {
              setValidationError(null);
              setTokenError(null);
              model.setTokenDraft(value);
            }}
            error={tokenError}
            inputRef={tokenRef}
            returnKeyType="done"
            onSubmitEditing={connect}
          />
          {failure ? <Alert title="Connection failed" message={failure} /> : null}
          <Inline gap={2}>
            <Button onPress={connect} busy={busy} disabled={busy || model.providerBusy}>
              Connect
            </Button>
          </Inline>
          <Text variant="caption" muted>
            Loopback ws:// or trusted secure wss:// endpoints only. The token stays in memory for
            this session.
          </Text>
        </Stack>
      ) : null}

      {!model.desktop && model.connectionStatus === 'reconnecting' ? (
        <Alert
          title="Reconnecting"
          message="Showing the last known providers and catalogs while the connection recovers."
        />
      ) : null}

      {model.chatAccess === 'missing' || model.chatGrantError !== null ? (
        <Stack gap={3}>
          <Alert
            title="Chat access is not granted"
            message="Chat stays blocked until this local client receives explicit generation access."
          />
          {model.chatGrantError !== null ? (
            <Alert title="Chat access was not granted" message={model.chatGrantError} />
          ) : null}
          <Inline gap={2}>
            <Button
              variant="outline"
              onPress={() => void model.allowChat()}
              busy={model.chatGrantBusy}
              disabled={!model.connected || model.chatGrantBusy || model.providerBusy}
            >
              Allow chat
            </Button>
          </Inline>
        </Stack>
      ) : null}
    </Stack>
  );
});
