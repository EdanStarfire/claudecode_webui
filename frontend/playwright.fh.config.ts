import { defineConfig, devices } from '@playwright/test';

/**
 * Follow-up history acceptance pass (issue #2676). Runs against an already running stack seeded by
 * `backend/tests/followup_history_demo.py seed --days 365` (see the header of tests/acceptance/followup-history-2676.spec.ts); starts nothing itself.
 *   FH_URL  Frontend API address (default http://127.0.0.1:8001)
 */
export default defineConfig({
  testDir: './tests/acceptance',
  testMatch: /followup-history-2676.*\.spec\.ts/, // two specs for two data sets: name the file
  timeout: 120_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: process.env.FH_URL ?? 'http://127.0.0.1:8001',
    headless: true,
    viewport: { width: 1440, height: 900 },
    actionTimeout: 8_000,
    navigationTimeout: 20_000,
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], launchOptions: { executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium' } },
    },
  ],
});
