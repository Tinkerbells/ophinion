// New file (not derived from Paseo): Models connection, chat access and header states.

import { useEffect, useRef, useState } from 'react';
import { observer } from 'mobx-react-lite';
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
  localizeMessage,
  useMessages,
} from '@ophinion/ui';

import {
  connectionPresentation,
  desktopConnectionPresentation,
} from '../../learning/connection-presentation';
import type { LlmSettingsModel } from '../../llm/model';
import { validateLlmConnection } from '../../llm/validation';

const connectionLabels = {
  ready: 'connected',
  error: 'failed',
  disconnected: 'disconnected',
  connecting: 'connecting',
  reconnecting: 'reconnecting',
} as const;

export interface ConnectionSectionProps {
  readonly model: LlmSettingsModel;
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- desktop and explicit connection states
export const ConnectionSection = observer(function ConnectionSection({
  model,
}: ConnectionSectionProps) {
  const t = useMessages();
  const endpointRef = useRef<FieldInputHandle | null>(null);
  const tokenRef = useRef<FieldInputHandle | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [endpointError, setEndpointError] = useState<string | null>(null);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const badge = connectionPresentation(model.connectionStatus, t);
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
    ? desktopConnectionPresentation(model.connectionStatus, failure, t)
    : null;
  const needsForm =
    !model.desktop &&
    model.connectionStatus !== 'ready' &&
    model.connectionStatus !== 'reconnecting';

  return (
    <Stack gap={3}>
      <Stack gap={2}>
        <Inline gap={2}>
          <Text variant="sectionTitle">{t('configuration')}</Text>
          <StatusBadge
            testID="connection-status"
            label={t(connectionLabels[model.connectionStatus])}
            tone={badge.tone}
          />
          {model.chatAccess === 'missing' ? (
            <StatusBadge label={t('chatNeeded')} tone="danger" />
          ) : null}
          {model.chatAccess === 'allowed' ? (
            <StatusBadge label={t('chatAllowed')} tone="success" />
          ) : null}
          {!model.desktop &&
          (model.connectionStatus === 'ready' || model.connectionStatus === 'reconnecting') ? (
            <Button
              variant="quiet"
              onPress={() => model.disconnect()}
              disabled={model.providerBusy}
            >
              {t('disconnect')}
            </Button>
          ) : null}
        </Inline>
        {needsForm ? (
          <Text variant="label" muted>
            {t('connectHelp')}
          </Text>
        ) : null}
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
            label={t('endpoint')}
            value={model.endpointDraft}
            onChangeText={(value) => {
              setValidationError(null);
              setEndpointError(null);
              model.setEndpointDraft(value);
            }}
            placeholder="ws://127.0.0.1:4317"
            error={endpointError ? localizeMessage(endpointError, t) : null}
            inputRef={endpointRef}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="next"
            onSubmitEditing={() => tokenRef.current?.focus()}
          />
          <Field
            label={t('token')}
            secureTextEntry
            value={model.tokenDraft}
            onChangeText={(value) => {
              setValidationError(null);
              setTokenError(null);
              model.setTokenDraft(value);
            }}
            error={tokenError ? localizeMessage(tokenError, t) : null}
            inputRef={tokenRef}
            returnKeyType="done"
            onSubmitEditing={connect}
          />
          {failure ? <Alert title={t('failed')} message={failure} /> : null}
          <Inline gap={2}>
            <Button onPress={connect} busy={busy} disabled={busy || model.providerBusy}>
              {t('connect')}
            </Button>
          </Inline>
          <Text variant="caption" muted>
            {t('tokenHelp')}
          </Text>
        </Stack>
      ) : null}

      {!needsForm && model.connectError && !model.desktop ? (
        <Alert title={t('connectionUnchanged')} message={model.connectError} />
      ) : null}

      {!model.desktop && model.connectionStatus === 'reconnecting' ? (
        <Alert title={t('reconnecting')} message={t('reconnectHelp')} />
      ) : null}

      {model.chatAccess === 'missing' || model.chatGrantError !== null ? (
        <Stack gap={3}>
          <Alert title={t('chatNotGrantedTitle')} message={t('chatNotGrantedMessage')} />
          {model.chatGrantError !== null ? (
            <Alert title={t('chatNotGrantedAlertTitle')} message={model.chatGrantError} />
          ) : null}
          <Inline gap={2}>
            <Button
              variant="outline"
              onPress={() => void model.allowChat()}
              busy={model.chatGrantBusy}
              disabled={!model.connected || model.chatGrantBusy || model.providerBusy}
            >
              {t('allow')}
            </Button>
          </Inline>
        </Stack>
      ) : null}
    </Stack>
  );
});
