import '../global.css';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { LayoutProvider, MarkdownHostProvider, preloadMarkdownParser } from '@ophinion/ui';
import { LearningConnectionProvider } from '../src/learning/connection-provider';
import { ReadingProvider, ReadingThemeHost } from '../src/reading/provider';
import { PracticeProvider } from '../src/practice/provider';
import { ShellProvider } from '../src/shell/context';
import { AppShell } from '../src/shell/app-shell';

// Start compiling the web Markdown WASM parser before the first transcript renders.
preloadMarkdownParser();

export default function AppLayout() {
  return (
    <SafeAreaProvider>
      <LayoutProvider>
        <ReadingProvider>
          <ReadingThemeHost>
            <MarkdownHostProvider>
              <ShellProvider>
                <LearningConnectionProvider>
                  <PracticeProvider>
                    <AppShell />
                  </PracticeProvider>
                </LearningConnectionProvider>
              </ShellProvider>
            </MarkdownHostProvider>
          </ReadingThemeHost>
        </ReadingProvider>
      </LayoutProvider>
    </SafeAreaProvider>
  );
}
