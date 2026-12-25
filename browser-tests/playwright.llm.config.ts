import { defineConfig } from '@playwright/test';

const fixture = 'http://localhost:4189';

export default defineConfig({
  testDir: '.',
  outputDir: 'test-results/llm',
  testMatch: /llm-.*\.spec\.ts/,
  workers: 1,
  timeout: 90000,
  expect: { timeout: 15000 },
  use: {
    baseURL: fixture,
    launchOptions: { executablePath: process.env.CHROMIUM_PATH },
    trace: 'retain-on-failure',
  },
  webServer: {
    command:
      'cd .. && pnpm exec tsc -b packages/daemon && pnpm run export:web && pnpm exec serve -s apps/app/dist -l 4189 --no-clipboard',
    url: fixture,
    reuseExistingServer: false,
    timeout: 240000,
    env: { EXPO_OFFLINE: '1', EXPO_NO_TELEMETRY: '1' },
  },
});
