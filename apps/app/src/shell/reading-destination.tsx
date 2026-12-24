// New file (not derived from Paseo): reading preferences destination inside the app shell.

import { observer } from 'mobx-react-lite';
import { ShellTopBar, Stack } from '@ophinion/ui';

import { ReadingScreen } from '../reading/reading-screen';
import { useShellModel } from './context';

export const ReadingDestination = observer(function ReadingDestination() {
  const model = useShellModel();

  return (
    <Stack gap={0} fill>
      <ShellTopBar
        title="Reading"
        sidebarOpen={model.sidebarOpen}
        onToggleSidebar={model.toggleSidebar}
      />
      <ReadingScreen />
    </Stack>
  );
});
