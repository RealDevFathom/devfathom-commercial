import type { Page } from '@playwright/test';
import { setTimeout as waitForClock } from 'node:timers/promises';
import { fixtureTotp } from '../../fixtures/restaurant-totp';

// Enrollment consumes a code. A restarted serial worker may also inherit a
// partially completed run, so its first usable code must postdate worker startup.
const period = 30_000;
let lastStep = Math.floor(Date.now() / period);
// Keep the key in the worker only. Browser processes do not need to inherit it.
const workerKey =
  process.env.TEST_WORKER_INDEX !== undefined ? process.env.RESTAURANT_E2E_APPROVAL_KEY : undefined;
if (workerKey) delete process.env.RESTAURANT_E2E_APPROVAL_KEY;

export async function nextRestaurantApprovalCode() {
  if (process.env.RESTAURANT_INTEGRATED_E2E !== '1' || !workerKey) {
    throw new Error('A fresh local restaurant approver enrollment is required.');
  }
  while (Math.floor(Date.now() / period) <= lastStep) {
    await waitForClock((lastStep + 1) * period - Date.now());
  }
  lastStep = Math.floor(Date.now() / period);
  return fixtureTotp(workerKey, lastStep * period);
}

/** For disposable restaurant actors only. Callers check the database and disable recording. */
export async function completeRestaurantApprovalSetup(
  page: Page,
  origin: string,
  password: string,
  onEnrolled?: (key: string) => void
) {
  const current = new URL(page.url());
  if (
    current.origin !== origin ||
    current.protocol !== 'http:' ||
    !current.port ||
    !['chai-chowk.localhost', 'www.localhost', 'restaurant-first-sale.localhost'].includes(
      current.hostname
    )
  ) {
    throw new Error('Restaurant approval setup requires the expected local fixture host.');
  }
  // A returning admin passes through /dashboard?landing=1 and /restaurant.
  // Opening a disclosure during that redirect closes it under the test's keyboard focus.
  await page.waitForURL(
    (url) =>
      url.origin === origin &&
      (url.pathname === '/approval-authenticator-setup' || url.pathname === '/restaurant/orders')
  );
  if (new URL(page.url()).pathname === '/approval-authenticator-setup') {
    try {
      const start = page.getByRole('form', { name: 'Start set-up' });
      await start.getByLabel('Your current password', { exact: true }).fill(password);
      await start.getByRole('button', { name: 'Continue', exact: true }).click();
      const form = page.getByRole('form', {
        name: 'Confirm your authenticator',
      });
      const key = (await form.locator('code').textContent())?.replace(/\s+/g, '');
      if (!key) throw new Error('No setup key.');
      await form.getByLabel('6-digit code from your app', { exact: true }).fill(fixtureTotp(key));
      await form.getByRole('button', { name: 'Check code and turn on', exact: true }).click();
      await page.getByRole('checkbox', { name: 'I have saved my recovery codes' }).check();
      await page.getByRole('button', { name: 'Continue to the workspace', exact: true }).click();
      await page.waitForURL(`${origin}/dashboard`);
      onEnrolled?.(key);
    } catch {
      // Keep the setup key and recovery codes out of Playwright failure snapshots.
      await page.close();
      throw new Error('The synthetic restaurant administrator could not complete enrollment.');
    }
  }
}
