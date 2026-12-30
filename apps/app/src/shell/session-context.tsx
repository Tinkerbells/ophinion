// New file (not derived from Paseo): built-in session context pane contribution.

import { observer } from 'mobx-react-lite';
import { Button, Inline, Pane, Stack, StatusBadge, Text, useMessages } from '@ophinion/ui';

import { useShellModel } from './context';

export const SessionContext = observer(function SessionContext() {
  const model = useShellModel();
  const t = useMessages();
  const title = model.activeSessionTitle ?? t('noSessionSelected');
  const messageCount = model.activeSessionMessages.length;

  return (
    <Pane padding={4}>
      <Stack gap={3}>
        <Inline gap={2}>
          <Text variant="title">{t('sessionContext')}</Text>
          <Button variant="quiet" size="sm" onPress={model.closeContext}>
            {t('closeContext')}
          </Button>
        </Inline>
        <Text variant="large">{title}</Text>
        <StatusBadge
          label={t(model.activeBusy ? 'busy' : 'readyStatus')}
          tone={model.activeBusy ? 'warning' : 'success'}
        />
        <Stack gap={1}>
          <Text variant="label" muted>
            {t('messagesLabel')}
          </Text>
          <Text>{String(messageCount)}</Text>
        </Stack>
        <Text muted>{t('draftsNote')}</Text>
      </Stack>
    </Pane>
  );
});
