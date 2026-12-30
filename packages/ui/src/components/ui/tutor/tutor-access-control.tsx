// New file (not derived from Paseo): explicit local tutor consent control for Model Settings.

import { View } from 'react-native';
import { useMessages } from '../../../messages';
import { accessReason } from './access-reason';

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
  const t = useMessages();
  if (loading === true) {
    return (
      <Inline gap={2}>
        <StatusBadge label={t('tutorAccessChecking')} tone="warning" />
      </Inline>
    );
  }
  if (access === null) return null;
  return (
    <Inline gap={2}>
      {access.available ? (
        <StatusBadge
          label={t(access.enabled ? 'tutorOn' : 'tutorOff')}
          tone={access.enabled ? 'success' : undefined}
        />
      ) : (
        <StatusBadge label={t('tutorUnavailable')} tone="warning" />
      )}
      {busy === true ? <StatusBadge label={t('saving')} tone="warning" /> : null}
    </Inline>
  );
}

function AccessNotice({
  access,
  error,
  onRetry,
}: Pick<TutorAccessControlProps, 'access' | 'error' | 'onRetry'>) {
  const t = useMessages();
  const reason = accessReason(access?.reason, t);
  if (error) {
    return (
      <Stack gap={2}>
        <Alert title={t(TUTOR_ACCESS_UNAVAILABLE_TITLE)} message={error} />
        {onRetry ? (
          <Inline gap={2}>
            <Button variant="outline" onPress={onRetry}>
              {t('retry')}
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
        {reason && reason.length > 0 ? reason : t('tutorIncompatibleReason')}
      </Text>
    );
  }
  return (
    <>
      <Text variant="caption" muted>
        {t(TUTOR_ACCESS_LOCAL_NOTE)}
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
  const t = useMessages();
  const label = modelLabel?.trim()
    ? t('tutorEnable', { name: modelLabel.trim() })
    : tutorSwitchLabel(modelLabel, t);
  const checked = access?.enabled === true;
  const switchDisabled = loading || busy || access === null || !access.available || Boolean(error);
  if (access === null && loading && !error) {
    return (
      <View className="w-full min-w-0 gap-3">
        <Text variant="sectionTitle">{t('tutor')}</Text>
        {modelLabel ? (
          <Text variant="caption" muted>
            {t('modelName', { name: modelLabel })}
          </Text>
        ) : null}
        <View style={{ minHeight: 96 }}>
          <LoadingState label={t(TUTOR_ACCESS_CHECKING_LABEL)} />
        </View>
      </View>
    );
  }
  return (
    <View className="w-full min-w-0 gap-3">
      <Stack gap={1}>
        <Text variant="sectionTitle">{t('tutor')}</Text>
        {modelLabel ? (
          <Text variant="caption" muted>
            {t('modelName', { name: modelLabel })}
          </Text>
        ) : null}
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
          description={t(TUTOR_ACCESS_DESCRIPTION)}
          testID={testID}
        />
      )}
      <AccessNotice access={access} error={error} onRetry={onRetry} />
    </View>
  );
}
