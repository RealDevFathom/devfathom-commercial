import { defineConfig } from '@playwright/test';
import agency from './playwright.agency.config';

export default defineConfig(agency, {
  testMatch: 'invoice-layout.spec.ts',
  outputDir: './playwright-artifacts/agency-invoice-layout',
  timeout: 180_000,
});
