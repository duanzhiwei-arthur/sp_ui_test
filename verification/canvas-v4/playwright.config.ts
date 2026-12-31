import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: '.', testMatch: '*.spec.ts', retries: 0, workers: 1, timeout: 90_000,
  outputDir: '../../test-results/canvas-v4-verification', reporter: 'list',
  use: { baseURL: 'https://jujubit.ai', channel: 'chromium', headless: true, actionTimeout: 12000 },
  projects: (['control', 'treatment'] as const).map(variant => ({
    name: variant,
    metadata: { canvasAssignment: { stableId: variant === 'control' ? '1' : '2', variant, experiment: 'canvas_v4_130' } },
  })),
});
