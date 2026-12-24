import type { ReactNode } from 'react';
import { View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { LayoutProvider, ThemeProvider, type Appearance } from '@ophinion/ui';

export interface StoryPreviewProps {
  readonly children: ReactNode;
  readonly appearance?: Appearance;
  readonly fullscreen?: boolean;
}

export function StoryPreview({
  children,
  appearance = 'light',
  fullscreen = false,
}: StoryPreviewProps) {
  return (
    <SafeAreaProvider>
      <LayoutProvider>
        <ThemeProvider appearance={appearance}>
          <View className={fullscreen ? 'flex-1 bg-surface0' : 'flex-1 bg-surface0 p-6'}>
            {children}
          </View>
        </ThemeProvider>
      </LayoutProvider>
    </SafeAreaProvider>
  );
}
