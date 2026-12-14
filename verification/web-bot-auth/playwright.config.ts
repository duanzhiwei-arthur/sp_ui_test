import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: '.', testMatch: '*.spec.ts', workers: 1, retries: 0,
  timeout: 20_000, reporter: 'list', outputDir: '../../test-results/web-bot-auth',
  use: { channel: process.env.QA_VERIFICATION_CHANNEL ?? 'chromium', trace: 'off', serviceWorkers: 'block' },
});
