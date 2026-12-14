import { defineConfig, devices } from '@playwright/test';
import 'dotenv/config';
import { webBotAuthRequested } from './tests/fixtures/shopify-web-bot-auth.js';

export default defineConfig({
  testDir: './tests',
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  // Production generation is not retried: a failed attempt may already have
  // created a billable task. Safe checks may still retry in CI.
  retries: process.env.CI && process.env.ALLOW_PRODUCTION_GENERATION !== 'true' ? 1 : 0,
  workers: 1,
  timeout: 300_000,
  expect: { timeout: 120_000 },
  reporter: [
    ['html', { open: 'never' }],
    ['list'],
    ['json', { outputFile: process.env.PLAYWRIGHT_RESULTS_FILE ?? 'test-results/results.json' }]
  ],
  use: {
    baseURL: process.env.BASE_URL ?? 'https://jujubit.ai',
    // The installed Chromium bundle is used directly; it avoids a separate
    // headless-shell download in scheduled macOS runs.
    channel: 'chromium',
    trace: webBotAuthRequested() ? 'off' : 'retain-on-failure',
    serviceWorkers: webBotAuthRequested() ? 'block' : 'allow',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
    actionTimeout: 120_000,
    navigationTimeout: 300_000
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }]
});
