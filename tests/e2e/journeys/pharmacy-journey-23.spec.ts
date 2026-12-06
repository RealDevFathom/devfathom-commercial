import { expect, type Page } from '@playwright/test';

import { completeWorkspaceSelection } from '../fixtures/restaurant-actor-accessibility';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';
import {
  fiscalAccessAudit,
  ledgerSnapshot,
  secondBranchId,
  test,
} from './pharmacy-journey-23.fixture';

// Run against the existing local pharmacy counter seed, using the two Chromium
// projects in playwright.config.ts and PLAYWRIGHT_BASE_URL on loopback.
test.use({ serviceWorkers: 'block' });
test.setTimeout(180_000);
const settled = { timeout: 30_000 };

async function signInCashier(page: Page, origin: string) {
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!password) throw new Error('Set the synthetic counter seed password.');
  // No provider calls, navigation or subresources outside the local app.
  await page
    .context()
    .route('**/*', (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
    );
  await page.goto('/login');
  // As in the counter lane, wait for a client control to respond before submitting.
  const passwordField = page.getByLabel('Password', { exact: true });
  const reveal = page.getByRole('button', { name: 'Show password' });
  await expect(async () => {
    if ((await passwordField.getAttribute('type')) === 'password') await reveal.click();
    await expect(passwordField).toHaveAttribute('type', 'text', { timeout: 500 });
  }).toPass(settled);
  await page.getByRole('button', { name: 'Hide password' }).click();
  await page.getByLabel('Email', { exact: true }).fill(PHARMACY_E2E.cashierEmail);
  await passwordField.fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await completeWorkspaceSelection(page, '/login', /^Fathom Pharmacy E2E/i);
  await expect(page).toHaveURL(/\/dashboard(?:\?|$)/, settled);
}

async function expectCashierMenus(page: Page, mobile: boolean) {
  const navigation = mobile
    ? page.getByRole('dialog', { name: 'Mobile navigation' }).getByRole('navigation', {
        name: 'Main navigation',
      })
    : page.getByRole('navigation', { name: 'Primary navigation' });
  if (mobile) await page.getByRole('button', { name: 'Open menu', exact: true }).click();
  await expect(navigation.getByRole('link', { name: 'Dashboard', exact: true })).toHaveAttribute(
    'aria-current',
    'page'
  );
  // Counter is capability-gated, so it only appears after the rail has its
  // server answer for the signed-in cashier. It may be inside Sell if it leaks.
  const sell = navigation.getByRole('button', { name: 'Sell', exact: true });
  const counter = navigation.getByRole('link', { name: 'Counter', exact: true });
  await expect(counter.or(sell)).toBeVisible(settled);

  const pharmacyHrefs = new Set<string>();
  const collectLinks = async () => {
    for (const href of await navigation
      .getByRole('link')
      .evaluateAll((links) => links.map((link) => link.getAttribute('href') ?? ''))) {
      if (href === '/pharmacy' || href.startsWith('/pharmacy/') || href === '/audit-logs') {
        pharmacyHrefs.add(href);
      }
    }
  };
  await collectLinks();
  // Desktop renders closed menus without their links. Open each disclosure,
  // including an unexpected one, before comparing the full destination set.
  if (!mobile) {
    const menus = navigation.getByRole('button', { expanded: false });
    for (const menu of await menus.all()) {
      const controls = await menu.getAttribute('aria-controls');
      if (!controls) throw new Error('Navigation disclosure is missing its panel reference.');
      const trigger = navigation.locator(`button[aria-controls="${controls}"]`);
      await trigger.click();
      await expect(trigger).toHaveAttribute('aria-expanded', 'true');
      await collectLinks();
      await trigger.press('Escape');
      await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    }
  }
  expect([...pharmacyHrefs].sort()).toEqual(['/pharmacy/counter', '/pharmacy/settings/pin']);
  for (const name of ['Dispense', 'Stock', 'Buy', 'Reports', 'Accounts']) {
    await expect(navigation.getByText(name, { exact: true })).toHaveCount(0);
  }
  await expect(counter).toBeVisible();
  if (mobile) {
    await navigation.getByRole('button', { name: 'Close menu', exact: true }).click();
    await expect(navigation).toBeHidden();
  }
}

test.beforeEach(async ({ page, browserName, isMobile }) => {
  expect(browserName).toBe('chromium');
  const viewport = isMobile ? { width: 375, height: 812 } : { width: 1440, height: 900 };
  await page.setViewportSize(viewport);
  expect(page.viewportSize()).toEqual(viewport);
});

test('cashier menus hide restricted work and typed addresses refuse without changing either branch', async ({
  page,
  baseURL,
  isMobile,
  journeyDb,
}) => {
  await signInCashier(page, new URL(baseURL!).origin);
  const before = await ledgerSnapshot(journeyDb);
  const oldAuditIds = (await fiscalAccessAudit(journeyDb)).map(({ id }) => id);
  expect(before).toMatchObject([
    { branchId: PHARMACY_E2E.branchId, stockUnits: expect.any(Number) },
    { branchId: secondBranchId, stockUnits: 0 },
  ]);
  expect(before[0]!.stockUnits).toBeGreaterThan(0);

  await test.step('Explore all cashier menus', async () => {
    await expectCashierMenus(page, isMobile);
  });

  await test.step('Enter the second branch day-close address', async () => {
    await page.goto(`/pharmacy/counter/close?branch=${secondBranchId}`);
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { name: 'Day close unavailable' })).toBeVisible(settled);
    await expect(
      main.getByText(
        'This day-close screen requires day-close permission. Ask your workspace administrator to review your day-close permission.',
        { exact: true }
      )
    ).toBeVisible(settled);
    await expect(main.getByRole('combobox', { name: 'Branch', exact: true })).toHaveCount(0);
  });

  await test.step('Enter the assigned branch Finance address', async () => {
    await page.goto(`/pharmacy/finance?branch=${PHARMACY_E2E.branchId}`);
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { name: 'Finance', level: 1 })).toBeVisible(settled);
    await expect(main.getByRole('heading', { name: 'Permission required' })).toBeVisible();
    await expect(
      main.getByText(
        'An organization administrator must perform financial postings and approve tax versions.',
        { exact: true }
      )
    ).toBeVisible();
    await expect(main.getByRole('table')).toHaveCount(0);
  });

  await test.step('Enter the second branch audited evidence address', async () => {
    await page.goto(`/pharmacy/accounts/fiscal-exceptions?branchId=${secondBranchId}`);
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { name: 'Evidence unavailable' })).toBeVisible(settled);
    await expect(main.getByRole('alert')).toContainText('Access denied.');
    await expect(main.getByRole('alert')).not.toContainText(
      /FORBIDDEN|TRPCError|INTERNAL_SERVER_ERROR/
    );
    await expect(main.getByRole('button', { name: 'Download page CSV' })).toBeDisabled();
    await expect(main.getByRole('link', { name: 'Download page CSV' })).toHaveCount(0);
    await expect(main.getByRole('table')).toHaveCount(0);
  });

  await test.step('Verify stock, money and the attributable refusal audit in PostgreSQL', async () => {
    await expect
      .poll(() => fiscalAccessAudit(journeyDb, oldAuditIds), settled)
      .toEqual([
        {
          id: expect.any(String),
          actorType: 'USER',
          actorRole: 'EMPLOYEE',
          source: 'TRPC',
          operation: 'READ',
          outcome: 'FAILURE',
          errorCode: 'FORBIDDEN',
          input: '[skipped]',
        },
      ]);
    expect(await ledgerSnapshot(journeyDb)).toEqual(before);
  });
});

test('the assigned branch Inventory address should refuse the cashier in plain words', async ({
  page,
  baseURL,
  journeyDb,
}) => {
  await signInCashier(page, new URL(baseURL!).origin);
  const before = await ledgerSnapshot(journeyDb);
  await page.goto(`/pharmacy/inventory?branch=${PHARMACY_E2E.branchId}`);
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { name: 'Inventory', level: 1 })).toBeVisible(settled);
  expect(await ledgerSnapshot(journeyDb)).toEqual(before);
  // Develop hides Inventory from the cashier's menus but opens the workspace
  // on a typed address: the page resolves branch assignment before reading lots,
  // without requiring inventory permission for that read. Remove when it refuses.
  // src/app/(app)/pharmacy/inventory/page.tsx:242, 254–257, 294–314.
  test.fail();
  await expect(
    main.getByText('You don’t have inventory access — ask an owner.', { exact: true })
  ).toBeVisible();
});
