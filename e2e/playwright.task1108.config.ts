import { defineConfig } from '@playwright/test';
import clinicFlowConfig from './playwright.task1008.config';

export default defineConfig({
  ...clinicFlowConfig,
  testMatch: 'task1108-document-upload.spec.ts',
  outputDir: process.env.UCC_REPORTS || '/tmp/ucc-task1108-e2e',
});
