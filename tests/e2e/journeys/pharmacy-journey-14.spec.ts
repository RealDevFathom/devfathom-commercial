import { createHash } from 'node:crypto';

import { expect as playwrightExpect, test, type Page } from '@playwright/test';

import { PHARMACY_E2E, PHARMACY_E2E_EXPECTED } from '../pharmacy-counter-fixture';
import {
  journeyBranches,
  journeyDatabase,
  localJourneyOrigin,
} from './pharmacy-journey-14.fixture';

test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy seed and local app.');

const expect = playwrightExpect.configure({ timeout: 15_000 });
const { otc } = PHARMACY_E2E.medicines;
const cashPerSale = PHARMACY_E2E_EXPECTED.otcStripPrice;
const cashForBothSales = PHARMACY_E2E_EXPECTED.otcTwoStripTotal;
const cashMinorPerSale = 2_500;
const unitsPerSale = 10;
const counter = '/pharmacy/counter';
const dayClose = '/pharmacy/counter/close';
const reopenReason = 'Journey 14 synthetic late customer';
const closeMessage =
  'Day closed. New tenders and drawer changes for this business date are blocked.';
const receiptName = /^Receipt (\d+) · Counter [A-Z0-9]{4}$/;

test.use({ serviceWorkers: 'block' });

async function openDrawerAndSell(page: Page, isMobile: boolean) {
  const openingCash = page.getByLabel('Opening cash', { exact: true });
  await openingCash.fill('0');
  await page.getByRole('button', { name: 'Open cash drawer', exact: true }).click();
  await expect(
    page.getByRole('status').filter({ hasText: 'Cash drawer opened for this counter' })
  ).toBeVisible();

  await page.getByLabel('Scan or search').fill(otc.brandName);
  await page
    .getByRole('list', { name: 'Search results' })
    .getByRole('button', { name: /^Quantity or batch first: .*Fathomol/ })
    .click();
  const line = page.getByRole('region', { name: 'Next line' });
  await expect(line).toContainText(otc.name);
  await line.getByRole('radio', { name: /^Strip\b/ }).click();
  await line.getByRole('button', { name: /^Add to cart/ }).click();
  const cart = page.getByRole('table', { name: 'Cart lines' });
  await expect(cart).toContainText(otc.name);
  await expect(cart).toContainText(cashPerSale);
  await expect(page.getByRole('list', { name: `Batch allocation for ${otc.name}` })).toContainText(
    `${unitsPerSale} units`
  );

  const payArea = isMobile
    ? page.getByLabel('Phone payment')
    : page.getByRole('complementary', { name: 'Bill total' });
  await payArea.getByRole('button', { name: /^Take payment/ }).click();
  const payment = page.getByRole('dialog', { name: `Take payment · ${cashPerSale}` });
  await expect(payment.getByLabel('Cash received')).toHaveValue(cashPerSale);
  await payment.getByRole('button', { name: 'Take payment', exact: true }).click();
  // Settlement and its read-back finish before the payment dialog closes.
  await expect(payment).toBeHidden({ timeout: 30_000 });
  const receipt = page.getByRole('region', { name: receiptName });
  await expect(receipt).toBeVisible();
  await expect(receipt).toContainText(otc.name);
  await expect(receipt).toContainText(otc.batchNumber);
  await expect(receipt).toContainText(cashPerSale);
  return Number(receiptName.exec((await receipt.getAttribute('aria-label')) ?? '')?.[1]);
}

async function reconcileAndLock(page: Page, expectedTotal: string, assertUncountedRefusal = false) {
  await expect(page.getByTestId('Expected cash')).toHaveText(expectedTotal);
  const count = page.getByLabel(/^Counted cash for drawer/);
  await expect(count).toHaveCount(1);
  const confirm = page.getByRole('checkbox', { name: /^I have counted every drawer/ });
  const lock = page.getByRole('button', { name: 'Close and lock day' });
  if (assertUncountedRefusal) {
    await confirm.check();
    await expect(lock).toBeDisabled();
    await expect(lock).toHaveAccessibleDescription(/Enter the counted cash for drawer 1/);
  }
  await count.fill(cashPerSale);
  await expect(page.getByTestId('Counted cash')).toHaveText(expectedTotal);
  await expect(page.getByTestId('Variance')).toHaveText('0.00');
  await confirm.check();
  await lock.click();
  await expect(page.getByRole('status').filter({ hasText: closeMessage })).toBeVisible();
  await expect(page.getByRole('group', { name: 'Tender totals' })).toContainText(
    `CASH · Received ${expectedTotal} · Refunds 0.00 · Net ${expectedTotal} PKR`
  );
}

async function expectCounterClosed(page: Page) {
  await expect(page.getByRole('status', { name: 'Business day closed' })).toContainText(
    'New bills, payments and drawer changes are blocked.'
  );
  await expect(page.getByLabel('Scan or search')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Open cash drawer', exact: true })).toHaveCount(0);
  const pay = page.getByRole('button', { name: /^Take payment/ });
  await expect(pay).toHaveCount(page.viewportSize()?.width === 375 ? 2 : 1);
  for (const button of await pay.all()) await expect(button).toBeDisabled();
}

// Seed a fresh disposable counter database using scripts/seed-pharmacy-e2e.ts and serve it
// locally. With PHARMACY_E2E=1 and PLAYWRIGHT_BASE_URL set to the loopback app, run
// bun run test:e2e tests/e2e/journeys/pharmacy-journey-14.spec.ts --workers=1
// Both existing Chromium projects run the journey, on different branches so we never
// overwrite immutable closes. Restore a fresh seeded database before another invocation.
test('manager closes, reopens with their PIN, trades and locks the same day again', async ({
  page,
  context,
  baseURL,
  browserName,
  isMobile,
}, testInfo) => {
  testInfo.setTimeout(150_000);
  expect(browserName).toBe('chromium');
  const origin = localJourneyOrigin(baseURL);
  const site = isMobile ? journeyBranches.mobile : journeyBranches.desktop;
  const other = isMobile ? journeyBranches.desktop : journeyBranches.mobile;
  const viewport = isMobile ? { width: 375, height: 812 } : { width: 1440, height: 900 };
  await page.setViewportSize(viewport);
  // No live browser calls. All interactions below use the loopback app.
  await context.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
  );

  const db = journeyDatabase();
  try {
    const manager = await db.seed(site);
    await test.step('Sign in as the assigned manager and establish the two branch baselines', async () => {
      await page.goto(`${origin}/login?callbackUrl=${encodeURIComponent(dayClose)}`);
      // The show-password control only works once the sign-in form is hydrated.
      const showPassword = page.getByRole('button', { name: 'Show password' });
      const password = page.locator('input[name="password"]');
      await expect(async () => {
        if ((await password.getAttribute('type')) === 'password') await showPassword.click();
        await expect(password).toHaveAttribute('type', 'text', { timeout: 500 });
      }).toPass({ timeout: 20_000 });
      await page.getByLabel('Email', { exact: true }).fill(manager.email);
      await password.fill(manager.password);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await expect(page).toHaveURL(`${origin}${dayClose}`, { timeout: 60_000 });
      await expect(page.getByRole('heading', { name: 'Day close', level: 1 })).toBeVisible();
      const branch = page.getByRole('combobox', { name: 'Branch', exact: true });
      // The heading renders before access and branch data arrive from the API.
      await expect(branch).toBeVisible({ timeout: 60_000 });
      await expect(branch).toHaveValue(site.id);
      await expect(branch.getByRole('option')).toHaveText([site.name]);
      await expect(page.getByText('Open day', { exact: true })).toBeVisible();
    });

    const dateField = page.getByLabel('Business date', { exact: true });
    await expect(dateField).toHaveValue(/^\d{4}-\d{2}-\d{2}$/);
    const date = await dateField.inputValue();
    const before = await db.readDay(site, date);
    const otherBefore = await db.readDay(other, date);
    expect(before).toEqual({
      stock: [{ onHandUnits: otc.onHandUnits }],
      sales: [],
      tenders: [],
      drawers: [],
      closes: [],
      reopens: [],
    });
    expect(otherBefore.stock).toHaveLength(1);

    const firstReceipt = await test.step('Sell one strip for cash and close the day', async () => {
      await page.goto(`${origin}${counter}`);
      await expect(page.getByRole('heading', { name: 'Counter', level: 1 })).toBeVisible();
      await expect(page.getByRole('combobox', { name: 'Branch', exact: true })).toHaveValue(
        site.id
      );
      const receipt = await openDrawerAndSell(page, isMobile);
      await page.goto(`${origin}${dayClose}`);
      await expect(dateField).toHaveValue(date);
      await reconcileAndLock(page, cashPerSale, true);
      return receipt;
    });
    const firstClose = await db.readDay(site, date);
    expect(firstClose.stock).toEqual([{ onHandUnits: otc.onHandUnits - unitsPerSale }]);
    expect(firstClose.closes).toHaveLength(1);
    expect(firstClose.reopens).toEqual([]);

    await test.step('Refuse counter trading and refuse reopening with an incorrect PIN', async () => {
      await page.goto(`${origin}${counter}`);
      await expectCounterClosed(page);
      await page.goto(`${origin}${dayClose}`);
      const reopen = page.getByRole('form', { name: 'Reopen today for trading' });
      const pin = reopen.getByLabel('Your staff PIN', { exact: true });
      await reopen.getByLabel('Reason for reopening').fill(reopenReason);
      await pin.fill('406215');
      await reopen.getByRole('button', { name: 'Reopen day for trading' }).click();
      await expect(reopen.getByRole('alert')).toHaveText(
        'Day not reopened. Enter your owner or manager staff PIN.'
      );
      await expect(pin).toHaveValue('');
      await expect(page.getByRole('status').filter({ hasText: closeMessage })).toBeVisible();
      expect(await db.readDay(site, date)).toEqual(firstClose);
    });

    await test.step('Reopen this day for trading with the manager’s own PIN', async () => {
      const reopen = page.getByRole('form', { name: 'Reopen today for trading' });
      await expect(reopen.getByLabel('Reason for reopening')).toHaveValue(reopenReason);
      await reopen.getByLabel('Your staff PIN', { exact: true }).fill(manager.pin);
      await reopen.getByRole('button', { name: 'Reopen day for trading' }).click();
      await expect(
        page.getByRole('status').filter({ hasText: /^Reopened for trading at/ })
      ).toContainText(reopenReason);
      await expect(reopen).toHaveCount(0);
    });

    const secondReceipt =
      await test.step('Make one more sale and lock the same business date again', async () => {
        await page.goto(`${origin}${counter}`);
        const receipt = await openDrawerAndSell(page, isMobile);
        expect(receipt).not.toBe(firstReceipt);
        await page.goto(`${origin}${dayClose}`);
        await expect(dateField).toHaveValue(date);
        await reconcileAndLock(page, cashForBothSales);
        await page.reload();
        await expect(dateField).toHaveValue(date);
        await expect(page.getByRole('status').filter({ hasText: closeMessage })).toBeVisible();
        await expect(page.getByTestId('Counted cash')).toHaveText(cashForBothSales);
        await page.goto(`${origin}${counter}`);
        await expectCounterClosed(page);
        return receipt;
      });

    await test.step('Verify stock, drawer money, both close snapshots and the reopen audit', async () => {
      const after = await db.readDay(site, date);
      expect(after.stock).toEqual([{ onHandUnits: otc.onHandUnits - 2 * unitsPerSale }]);
      expect(after.sales).toEqual(
        [firstReceipt, secondReceipt].map((receiptNumber) => ({
          id: expect.any(String),
          receiptNumber,
          status: 'COMPLETED',
          createdByUserId: manager.id,
        }))
      );
      expect(after.drawers).toEqual(
        [1, 2].map(() => ({
          id: expect.any(String),
          status: 'CLOSED',
          countedCashMinor: cashMinorPerSale,
          closedByActorId: manager.id,
        }))
      );
      expect(after.tenders).toEqual(
        after.sales.map((sale, i) => ({
          saleId: sale.id,
          type: 'CASH',
          amountMinor: cashMinorPerSale,
          cashReceivedMinor: cashMinorPerSale,
          changeGivenMinor: 0,
          actorId: manager.id,
          drawerSessionId: after.drawers[i]!.id,
        }))
      );
      expect(after.closes).toHaveLength(2);
      expect(after.closes[0]).toEqual(firstClose.closes[0]);
      for (const [index, close] of after.closes.entries()) {
        const amount = cashMinorPerSale * (index + 1);
        expect(close).toMatchObject({
          sequence: index + 1,
          supersedesCloseId: index === 0 ? null : after.closes[0]!.id,
          actorId: manager.id,
          grossSalesMinor: amount,
          netSalesMinor: amount,
          refundTotalMinor: 0,
          cashExpectedMinor: amount,
          cashCountedMinor: amount,
          cashVarianceMinor: 0,
        });
      }
      expect(after.reopens).toHaveLength(1);
      const reopened = after.reopens[0]!;
      expect(reopened).toMatchObject({
        closeId: after.closes[0]!.id,
        actorId: manager.id,
        reason: reopenReason,
      });
      expect(reopened.createdAt.getTime()).toBeGreaterThan(after.closes[0]!.createdAt.getTime());
      expect(reopened.createdAt.getTime()).toBeLessThan(after.closes[1]!.createdAt.getTime());
      await expect
        .poll(async () =>
          (await db.readReopenAudit(manager.id)).filter((row) => row.outcome === 'SUCCESS')
        )
        .toHaveLength(1);
      const audits = await db.readReopenAudit(manager.id);
      expect(audits.filter((row) => row.outcome === 'SUCCESS')).toEqual([
        expect.objectContaining({
          actorId: manager.id,
          targetType: 'PharmacyDailyClose',
          targetId: reopened.closeId,
          metadata: expect.objectContaining({
            branchId: site.id,
            businessDate: date,
            reopenId: reopened.id,
            policy: 'PHARMACY_DAY_REOPEN_MANAGER_PIN',
            pinVerified: true,
          }),
          input: expect.objectContaining({
            reason: {
              redacted: 'text',
              length: reopenReason.length,
              sha256: createHash('sha256').update(reopenReason).digest('hex'),
            },
            ownerPin: '[REDACTED]',
          }),
        }),
      ]);
      expect(audits.filter((row) => row.errorCode === 'DAY_REOPEN_PIN_REFUSED')).toEqual([
        expect.objectContaining({
          actorId: manager.id,
          outcome: 'FAILURE',
          metadata: { policy: 'PHARMACY_DAY_REOPEN_MANAGER_PIN', pinVerified: false },
        }),
      ]);
      expect(await db.readDay(other, date)).toEqual(otherBefore);
    });
  } finally {
    await db.close();
  }
});
