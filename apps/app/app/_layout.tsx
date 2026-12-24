import '../global.css';
import { Slot } from 'expo-router';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { LayoutProvider } from '@ophinion/ui';
import { ReadingProvider, ReadingThemeHost } from '../src/reading/provider';

export default function AppLayout() {
  return (
    <SafeAreaProvider>
      <LayoutProvider>
        <ReadingProvider>
          <ReadingThemeHost>
            <Slot />
          </ReadingThemeHost>
        </ReadingProvider>
      </LayoutProvider>
    </SafeAreaProvider>
  );
}
