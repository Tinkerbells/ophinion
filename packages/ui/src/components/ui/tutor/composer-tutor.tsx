// Tutor availability belongs in the scrollable conversation, not the input toolbar.

import { View } from 'react-native';
import { useMessages } from '../../../messages';
import { accessReason } from './access-reason';

import { Button } from '../controls/button';
import { Alert, StatusBadge } from '../feedback';
import { Inline, Stack, Text } from '../layout';
import {
  TUTOR_ACCESS_CHECKING_LABEL,
  TUTOR_ACCESS_OFF_MESSAGE,
  TUTOR_ACCESS_UNAVAILABLE_TITLE,
} from './copy';
import type { ComposerTutorProps } from './types';

export function TutorAccessNotice({ tutor }: { readonly tutor: ComposerTutorProps }) {
  const t = useMessages();
  const error = tutor.error?.trim();
  if (error) {
    return (
      <View testID="tutor-access-notice">
        <Stack gap={2}>
          <Alert title={t(TUTOR_ACCESS_UNAVAILABLE_TITLE)} message={error} />
          {tutor.onRetry ? (
            <Inline gap={2}>
              <Button variant="outline" onPress={tutor.onRetry} disabled={tutor.busy}>
                {t('retry')}
              </Button>
            </Inline>
          ) : null}
        </Stack>
      </View>
    );
  }
  const access = tutor.access;
  if (access === null) {
    if (tutor.loading === true) {
      return (
        <Text variant="caption" muted>
          {t(TUTOR_ACCESS_CHECKING_LABEL)}
        </Text>
      );
    }
    return null;
  }
  if (!access.available) {
    const reason = accessReason(access.reason, t);
    return (
      <View className="min-w-0 flex-wrap items-center gap-2" testID="tutor-access-notice">
        <StatusBadge label={t('tutorUnavailable')} tone="warning" />
        {reason && reason.length > 0 ? (
          <Text variant="caption" muted>
            {reason}
          </Text>
        ) : null}
        {tutor.onConfigure ? (
          <Button variant="outline" onPress={tutor.onConfigure}>
            {t('tutorSettings')}
          </Button>
        ) : null}
      </View>
    );
  }
  if (!access.enabled) {
    return (
      <View className="min-w-0 flex-wrap items-center gap-2" testID="tutor-access-notice">
        <StatusBadge label={t('tutorOff')} />
        <Text variant="caption" muted>
          {t(TUTOR_ACCESS_OFF_MESSAGE)}
        </Text>
        {tutor.onConfigure ? (
          <Button variant="outline" onPress={tutor.onConfigure}>
            {t('tutorSettings')}
          </Button>
        ) : null}
      </View>
    );
  }
  return null;
}
