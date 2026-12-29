import { defineConfig, devices } from '@playwright/test';

/**
 * At a Glance acceptance pass (issue #2640). Runs against an already running stack seeded by
 * `backend/tests/at_a_glance_demo.py` (see tests/acceptance/at-a-glance-2640.spec.ts); starts nothing itself.
 *   AAG_URL  Frontend API address (default http://127.0.0.1:8001)
 */
export default defineConfig({
  testDir: './tests/acceptance',
  timeout: 120_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: process.env.AAG_URL ?? 'http://127.0.0.1:8001',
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
