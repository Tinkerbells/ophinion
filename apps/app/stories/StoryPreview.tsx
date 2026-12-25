import type { ReactNode } from 'react';
import { useWindowDimensions, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { LayoutProvider, ThemeProvider, type Appearance } from '@ophinion/ui';

export interface StoryPreviewProps {
  readonly children: ReactNode;
  readonly appearance?: Appearance;
  readonly fullscreen?: boolean;
}

function PreviewFrame({ fullscreen, children }: StoryPreviewProps) {
  const { height } = useWindowDimensions();
  return (
    <View
      className={
        fullscreen ? 'w-full bg-surface0' : 'w-full items-center justify-center bg-surface0 p-5'
      }
      style={fullscreen ? { height } : { minHeight: height }}
    >
      {fullscreen ? (
        children
      ) : (
        <View className="w-full" style={{ maxWidth: 560 }}>
          {children}
        </View>
      )}
    </View>
  );
}

export function StoryPreview({ children, appearance, fullscreen = false }: StoryPreviewProps) {
  const embedded = typeof document !== 'undefined' && window !== window.parent;
  let theme = appearance ?? 'light';
  if (embedded && (!appearance || appearance === 'system')) {
    theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  }
  return (
    <SafeAreaProvider>
      <LayoutProvider>
        <ThemeProvider appearance={theme}>
          <PreviewFrame fullscreen={fullscreen}>{children}</PreviewFrame>
        </ThemeProvider>
      </LayoutProvider>
    </SafeAreaProvider>
  );
}
