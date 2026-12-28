// New file (not derived from Paseo): explicit local tutor consent control for Model Settings.

import { View } from 'react-native';

import { Button, Switch } from '../controls';
import { Alert, LoadingState, StatusBadge } from '../feedback';
import { Inline, Stack, Text } from '../layout';
import {
  TUTOR_ACCESS_CHECKING_LABEL,
  TUTOR_ACCESS_DESCRIPTION,
  TUTOR_ACCESS_LOCAL_NOTE,
  TUTOR_ACCESS_UNAVAILABLE_TITLE,
  tutorSwitchLabel,
} from './copy';
import type { TutorAccessControlProps } from './types';

function AccessStatusBadges({
  access,
  loading,
  busy,
}: Pick<TutorAccessControlProps, 'access' | 'loading' | 'busy'>) {
  if (loading === true) {
    return (
      <Inline gap={2}>
        <StatusBadge label="Checking tutor access" tone="warning" />
      </Inline>
    );
  }
  if (access === null) return null;
  return (
    <Inline gap={2}>
      {access.available ? (
        <StatusBadge
          label={access.enabled ? 'Tutor on' : 'Tutor off'}
          tone={access.enabled ? 'success' : undefined}
        />
      ) : (
        <StatusBadge label="Tutor unavailable" tone="warning" />
      )}
      {busy === true ? <StatusBadge label="Saving" tone="warning" /> : null}
    </Inline>
  );
}

function AccessNotice({
  access,
  error,
  onRetry,
}: Pick<TutorAccessControlProps, 'access' | 'error' | 'onRetry'>) {
  const reason = access?.reason?.trim();
  if (error) {
    return (
      <Stack gap={2}>
        <Alert title={TUTOR_ACCESS_UNAVAILABLE_TITLE} message={error} />
        {onRetry ? (
          <Inline gap={2}>
            <Button variant="outline" onPress={onRetry}>
              Retry
            </Button>
          </Inline>
        ) : null}
      </Stack>
    );
  }
  if (access === null) return null;
  if (!access.available) {
    return (
      <Text variant="caption" muted>
        {reason && reason.length > 0
          ? reason
          : 'This model cannot use tutor tools yet. Choose another model or configure a compatible one.'}
      </Text>
    );
  }
  return (
    <>
      <Text variant="caption" muted>
        {TUTOR_ACCESS_LOCAL_NOTE}
      </Text>
      {reason && reason.length > 0 ? (
        <Text variant="caption" muted>
          {reason}
        </Text>
      ) : null}
    </>
  );
}

export function TutorAccessControl({
  access,
  modelLabel,
  loading = false,
  busy = false,
  error,
  onChange,
  onRetry,
  testID,
}: TutorAccessControlProps) {
  const label = tutorSwitchLabel(modelLabel);
  const checked = access?.enabled === true;
  const switchDisabled = loading || busy || access === null || !access.available || Boolean(error);
  if (access === null && loading && !error) {
    return (
      <View className="w-full min-w-0 gap-3">
        <Text variant="sectionTitle">AI tutor</Text>
        {modelLabel ? <Text variant="caption" muted>{`Model: ${modelLabel}`}</Text> : null}
        <View style={{ minHeight: 96 }}>
          <LoadingState label={TUTOR_ACCESS_CHECKING_LABEL} />
        </View>
      </View>
    );
  }
  return (
    <View className="w-full min-w-0 gap-3">
      <Stack gap={1}>
        <Text variant="sectionTitle">AI tutor</Text>
        {modelLabel ? <Text variant="caption" muted>{`Model: ${modelLabel}`}</Text> : null}
      </Stack>
      <AccessStatusBadges access={access} loading={loading} busy={busy} />
      {access === null ? null : (
        <Switch
          checked={checked}
          onCheckedChange={(next) => {
            if (!switchDisabled) onChange(next);
          }}
          disabled={switchDisabled}
          label={label}
          description={TUTOR_ACCESS_DESCRIPTION}
          testID={testID}
        />
      )}
      <AccessNotice access={access} error={error} onRetry={onRetry} />
    </View>
  );
}
