import { defineConfig } from '@playwright/test';

import rootConfig from './playwright.config';

export default defineConfig(rootConfig, {
  testMatch: '**/tests/e2e/journeys/*.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  use: {
    trace: 'off',
  },
});
