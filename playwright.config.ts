import { defineConfig } from '@playwright/test';
const stories = 'http://localhost:6006';
const production = 'http://localhost:4186';
export default defineConfig({
  testDir: './browser-tests',
  workers: 2,
  timeout: 60000,
  expect: { timeout: 15000 },
  use: { launchOptions: { executablePath: process.env.CHROMIUM_PATH }, trace: 'retain-on-failure' },
  projects: [
    { name: 'stories', testMatch: /storylite.*\.spec\.ts/, use: { baseURL: stories } },
    { name: 'reading', testMatch: /reading.*\.spec\.ts/, use: { baseURL: production } },
    { name: 'shell', testMatch: /app-shell.*\.spec\.ts/, use: { baseURL: production } },
    {
      name: 'practice',
      testMatch: /practice.*\.spec\.ts/,
      use: { baseURL: production, trace: 'off' },
    },
  ],
  webServer: [
    {
      command: 'pnpm run stories',
      url: stories,
      reuseExistingServer: !process.env.CI,
      timeout: 120000,
      env: { EXPO_NO_TELEMETRY: '1', EXPO_OFFLINE: '1' },
    },
    {
      command: 'pnpm run export:web && pnpm exec serve -s apps/app/dist -l 4186 --no-clipboard',
      url: production,
      timeout: 180000,
      env: { EXPO_OFFLINE: '1', EXPO_NO_TELEMETRY: '1' },
    },
  ],
});
