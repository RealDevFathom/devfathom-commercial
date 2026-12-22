import { defineConfig } from '@playwright/test';

import agency from './playwright.agency.config';
import { resolveAgencyE2eDatabaseUrl } from './scripts/agency-e2e-environment';

const databaseUrl = new URL(resolveAgencyE2eDatabaseUrl());
const database = decodeURIComponent(databaseUrl.pathname.slice(1));
if (
  !['localhost', '127.0.0.1', '[::1]'].includes(databaseUrl.hostname) ||
  databaseUrl.search ||
  !/(?:^|[-_])invoice(?:[-_]|$)/i.test(database)
) {
  throw new Error(
    'Invoice reconciliation requires a dedicated disposable invoice database on loopback.'
  );
}

export default defineConfig(agency, {
  testMatch: 'invoice-reconciliation.spec.ts',
  outputDir: './playwright-artifacts/agency-invoice',
});
