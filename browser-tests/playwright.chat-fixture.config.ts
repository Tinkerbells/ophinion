import { defineConfig } from '@playwright/test';

const fixture = 'http://localhost:4188';

export default defineConfig({
  testDir: '.',
  outputDir: 'test-results/chat',
  testMatch: /chat-fixture\.spec\.ts/,
  workers: 1,
  timeout: 60000,
  expect: { timeout: 15000 },
  use: {
    baseURL: fixture,
    launchOptions: { executablePath: process.env.CHROMIUM_PATH },
    trace: 'retain-on-failure',
  },
  webServer: {
    command:
      // Metro can reuse the production export's module graph across resolver overrides.
      'cd ../apps/app && EXPO_OVERRIDE_METRO_CONFIG="$PWD/metro.chat-fixture.cjs" pnpm exec expo export --platform web --output-dir .expo/chat-fixture-dist --clear --max-workers 2 && cd ../.. && pnpm exec serve -s apps/app/.expo/chat-fixture-dist -l 4188 --no-clipboard',
    url: fixture,
    reuseExistingServer: false,
    timeout: 180000,
    env: { EXPO_OFFLINE: '1', EXPO_NO_TELEMETRY: '1' },
  },
});
