import { defineConfig, devices } from '@playwright/test';

import { pharmacyE2eEnvironment } from './scripts/pharmacy-e2e-environment';

// DEV-958 visual QA: the cash closing choice on onboarding, the Close a cash shift entry in the role
// editor, and the counter's Close shift state. One spec, run after scripts/seed-pharmacy-e2e.ts and
// scripts/seed-ow6-qa.ts (it signs in as that seed's owner) on a disposable database.
const env = pharmacyE2eEnvironment();
// The spec writes image files and report.json only with this opt-in, so no other config that
// matches the spec (the default one with PHARMACY_E2E=1) can overwrite the committed evidence.
process.env.DEV958_CAPTURE ??= '1';
const port = Number(process.env.PLAYWRIGHT_PORT ?? 4333);
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: './tests/e2e/screens',
  testMatch: 'shift-close.dev958.spec.ts',
  outputDir: './playwright-artifacts/dev958-screens',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 180_000,
  reporter: 'list',
  use: {
    baseURL,
    trace: 'off',
    screenshot: 'off',
    video: 'off',
    ...devices['Desktop Chrome'],
    // Set when the installed Chromium is not the one this Playwright version downloads.
    launchOptions: process.env.PLAYWRIGHT_CHROMIUM_PATH
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH }
      : {},
  },
  webServer: {
    command: `bun run dev --hostname 127.0.0.1 --port ${port}`,
    url: baseURL,
    reuseExistingServer: true,
    timeout: 120_000,
    env: {
      DATABASE_URL: env.DATABASE_URL!,
      TEST_DATABASE_URL: env.TEST_DATABASE_URL!,
      PHARMACY_E2E: '1',
      AUTH_SECRET: process.env.AUTH_SECRET ?? '',
      AUTH_TRUST_HOST: 'true',
      AUTH_URL: baseURL,
      SHARED_APP_HOSTS: '127.0.0.1,www.localhost',
      PLATFORM_BASE_DOMAIN: 'localhost',
    },
  },
});
