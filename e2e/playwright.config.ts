import path from 'node:path';
import { defineConfig } from '@playwright/test';
// Reports live OUTSIDE the app repo: files written inside it make the Next dev watcher reload pages mid-test.
const R = process.env.UCC_REPORTS || '/workspace/ai-logs/e2e-reports';
export default defineConfig({
  testDir: './tests',
  // Admin audit is opt-in (UCC_ADMIN_E2E=1): it adds a login + heavy pages that push Next dev over its heap cap mid-suite.
  // Task 1008 has a dedicated runner and requires the app behavior in PR #379.
  testIgnore: ['**/task1008-clinic-flow.spec.ts', '**/task1108-document-upload.spec.ts', ...(process.env.UCC_ADMIN_E2E ? [] : ['**/admin.spec.ts'])],
  globalSetup: './global-setup.ts', workers: 1, fullyParallel: false, retries: 0,
  globalTimeout: 40 * 60_000,
  timeout: 15 * 60_000, expect: { timeout: 30_000 },
  outputDir: R + '/artifacts',
  reporter: [['list'], ['json', { outputFile: R + '/results.json' }], ['html', { outputFolder: R + '/html', open: 'never' }]],
  use: {
    storageState: path.join(import.meta.dirname, '.secrets/state.json'),
    baseURL: process.env.UCC_BASE_URL || 'http://localhost:3210',
    viewport: { width: 1440, height: 900 }, navigationTimeout: 240_000, actionTimeout: 45_000,
    screenshot: 'only-on-failure', trace: process.env.UCC_NO_TRACE === '1' ? 'off' : 'retain-on-failure', headless: true,
    launchOptions: process.env.PW_CHROME ? { executablePath: process.env.PW_CHROME } : {},
  },
});
