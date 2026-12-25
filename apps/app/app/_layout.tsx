import '../global.css';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { LayoutProvider } from '@ophinion/ui';
import { LearningConnectionProvider } from '../src/learning/connection-provider';
import { ReadingProvider, ReadingThemeHost } from '../src/reading/provider';
import { PracticeProvider } from '../src/practice/provider';
import { ShellProvider } from '../src/shell/context';
import { AppShell } from '../src/shell/app-shell';

export default function AppLayout() {
  return (
    <SafeAreaProvider>
      <LayoutProvider>
        <ReadingProvider>
          <ReadingThemeHost>
            <ShellProvider>
              <LearningConnectionProvider>
                <PracticeProvider>
                  <AppShell />
                </PracticeProvider>
              </LearningConnectionProvider>
            </ShellProvider>
          </ReadingThemeHost>
        </ReadingProvider>
      </LayoutProvider>
    </SafeAreaProvider>
  );
}
