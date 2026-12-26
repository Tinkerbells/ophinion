import { observer } from 'mobx-react-lite';
import { AppearancePicker, FontSettings, Pane, Stack, Text, useLayout } from '@ophinion/ui';
import { useReadingModel } from '../../src/reading/provider';

export default observer(function AppearanceScreen() {
  const model = useReadingModel();
  const { compact } = useLayout();
  return (
    <Pane scroll padding={compact ? 4 : 6}>
      <Stack gap={8}>
        <AppearancePicker
          lightTheme={model.lightTheme}
          value={model.applied.appearance}
          onChange={model.setAppearance}
        />
        <FontSettings fonts={model.fonts} onChange={model.setFonts} />
        <Text muted variant="caption">
          These preferences reset when you close the app.
        </Text>
      </Stack>
    </Pane>
  );
});
