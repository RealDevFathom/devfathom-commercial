import { defineConfig } from '@playwright/test';

import rootConfig from './playwright.config';

export default defineConfig({
  ...rootConfig,
  projects: rootConfig.projects?.filter((project) => project.name === 'chromium-desktop'),
  testMatch: '**/tests/e2e/journeys/*.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  use: {
    ...rootConfig.use,
    trace: 'off',
  },
});
