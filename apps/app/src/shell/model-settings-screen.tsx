// New file (not derived from Paseo): honest model configuration destination.

import { observer } from 'mobx-react-lite';
import { useRouter } from 'expo-router';
import { Button, Inline, Pane, ShellTopBar, Stack, Text } from '@ophinion/ui';

import { useShellModel } from './context';

export const ModelSettingsScreen = observer(function ModelSettingsScreen() {
  const model = useShellModel();
  const router = useRouter();

  return (
    <Stack gap={0} fill>
      <ShellTopBar
        title="Models"
        sidebarOpen={model.sidebarOpen}
        onToggleSidebar={model.toggleSidebar}
      />
      <Pane padding={5}>
        <Stack gap={4}>
          <Stack gap={2}>
            <Text variant="title">Model configuration</Text>
            <Text muted>
              No model providers are connected yet. You can draft a message, but sending is
              unavailable.
            </Text>
          </Stack>
          <Inline gap={2}>
            <Button variant="outline" onPress={() => router.navigate('/')}>
              Back to session workspace
            </Button>
          </Inline>
        </Stack>
      </Pane>
    </Stack>
  );
});
