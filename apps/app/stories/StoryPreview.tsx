import type { ReactNode } from 'react';
import { useWindowDimensions, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { LayoutProvider, ThemeProvider, type Appearance } from '@ophinion/ui';

export interface StoryPreviewProps {
  readonly children: ReactNode;
  readonly appearance?: Appearance;
  readonly fullscreen?: boolean;
  readonly viewport?: boolean;
}

function previewClass(viewport: boolean, fullscreen: boolean): string {
  if (viewport) return 'w-full bg-surface0';
  if (fullscreen) return 'flex-1 bg-surface0';
  return 'flex-1 bg-surface0 p-6';
}

function PreviewFrame({
  viewport,
  fullscreen,
  children,
}: {
  readonly viewport: boolean;
  readonly fullscreen: boolean;
  readonly children: ReactNode;
}) {
  const { height } = useWindowDimensions();
  return (
    <View
      nativeID={viewport ? 'story-viewport' : undefined}
      className={previewClass(viewport, fullscreen)}
      style={viewport ? { height } : undefined}
    >
      {children}
    </View>
  );
}

export function StoryPreview({
  children,
  appearance = 'light',
  fullscreen = false,
  viewport = false,
}: StoryPreviewProps) {
  return (
    <SafeAreaProvider>
      <LayoutProvider>
        <ThemeProvider appearance={appearance}>
          <PreviewFrame viewport={viewport} fullscreen={fullscreen}>
            {children}
          </PreviewFrame>
        </ThemeProvider>
      </LayoutProvider>
    </SafeAreaProvider>
  );
}
