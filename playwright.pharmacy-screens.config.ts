import { defineConfig, devices } from '@playwright/test';
import counter from './playwright.pharmacy-counter.config';

// Reuse the isolated counter app, never the default browser database. Each
// spec owns all four viewport sizes, both themes and its fixture teardown.
export default defineConfig({
  ...counter,
  testDir: './tests/e2e/screens',
  testMatch: '*.s{1,7,8,10,16,18,19,20}.spec.ts',
  projects: [{ name: 'pharmacy-screens', use: { ...devices['Desktop Chrome'] } }],
  outputDir: './playwright-artifacts/pharmacy-screens',
  fullyParallel: false,
  workers: 1,
  timeout: 120_000,
});
