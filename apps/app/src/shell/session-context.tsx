// New file (not derived from Paseo): built-in session context pane contribution.

import { observer } from 'mobx-react-lite';
import { Button, Inline, Pane, Stack, StatusBadge, Text } from '@ophinion/ui';

import { useShellModel } from './context';

export const SessionContext = observer(function SessionContext() {
  const model = useShellModel();
  const title = model.activeSessionTitle ?? 'No session selected';
  const messageCount = model.activeSessionMessages.length;

  return (
    <Pane padding={4}>
      <Stack gap={3}>
        <Inline gap={2}>
          <Text variant="title">Session context</Text>
          <Button variant="quiet" size="sm" onPress={model.closeContext}>
            Close context
          </Button>
        </Inline>
        <Text variant="large">{title}</Text>
        <StatusBadge
          label={model.activeBusy ? 'Busy' : 'Ready'}
          tone={model.activeBusy ? 'warning' : 'success'}
        />
        <Stack gap={1}>
          <Text variant="label" muted>
            Messages
          </Text>
          <Text>{String(messageCount)}</Text>
        </Stack>
        <Text muted>Drafts are kept only until you close the app.</Text>
      </Stack>
    </Pane>
  );
});
