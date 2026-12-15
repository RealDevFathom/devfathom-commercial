import { defineConfig } from '@playwright/test';

import journeys from './playwright.pharmacy-journeys.f11.config';

if (process.env.PHARMACY_E2E !== '1' || process.env.PHARMACY_EXCEPTION_REPLAY !== '1') {
  throw new Error('Opt in to the exception replay on a disposable local purchasing seed.');
}

export default defineConfig({
  ...journeys,
  testMatch: 'pharmacy-exception-resolution.replay.ts',
  outputDir: './playwright-artifacts/pharmacy-exception',
});
