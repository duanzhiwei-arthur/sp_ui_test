import { defineConfig } from '@playwright/test';
import path from 'node:path';
import stable from '../canvas-v3/stable.config.js';

// Preserve the control suite, isolated browser settings and generation budget.
export default defineConfig({
  ...stable,
  outputDir: path.resolve(__dirname, '../../test-results/canvas-v4'),
  projects: stable.projects!.map(project => ({
    ...project,
    ...(project.name === 'canvas-treatment' ? { testDir: __dirname, testMatch: 'v4.spec.ts' } : {}),
    metadata: { canvasAssignment: { ...project.metadata!.canvasAssignment, experiment: 'canvas_v4_130' } },
  })),
});
