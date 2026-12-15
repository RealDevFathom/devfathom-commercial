import { expect, test, type Locator, type Page } from '@playwright/test';

import { PHARMACY_E2E } from '../pharmacy-counter-fixture';
import {
  assertLocalApp,
  otherBranchId,
  otherBranchUnits,
  payerName,
  prepareJourney,
  readJourney,
  walletDestination,
} from './pharmacy-journey-4.fixture';

// Start a loopback app with the Pharmacy counter lane's environment/seed, then
// select chromium-desktop in the root Playwright config. This spec supplies
// both layouts itself. The existing dedicated counter lane has a fixed allowlist.
test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy seed and local app.');
test.describe.configure({ mode: 'default', timeout: 120_000 });

const { branchId, branchName, cashierId, cashierEmail, medicines } = PHARMACY_E2E;
const { otc } = medicines;
const counterPath = `/pharmacy/counter?branchId=${branchId}`;

async function signInCashier(page: Page) {
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!password) throw new Error('The synthetic cashier needs the pharmacy seed password.');
  await page.goto(`/login?callbackUrl=${encodeURIComponent(counterPath)}`);
  // Showing the password proves the client form, not its pre-hydration fallback, is active.
  await expect(async () => {
    if ((await page.getByLabel('Password', { exact: true }).getAttribute('type')) === 'password') {
      await page.getByRole('button', { name: 'Show password' }).click();
    }
    await expect(page.getByLabel('Password', { exact: true })).toHaveAttribute('type', 'text');
  }).toPass({ timeout: 15_000 });
  await page.getByLabel('Email', { exact: true }).fill(cashierEmail);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(counterPath, { timeout: 60_000 });
}

async function addOneUnit(page: Page) {
  const search = page.getByLabel('Scan or search');
  await search.fill(otc.brandName);
  const result = page
    .getByRole('list', { name: 'Search results' })
    .getByRole('button')
    .filter({ hasText: otc.name });
  await expect(result).toBeVisible({ timeout: 15_000 });
  await result.click();
  const line = page
    .getByRole('table', { name: 'Cart lines' })
    .getByRole('row')
    .filter({
      has: page.getByRole('rowheader', { name: new RegExp(`^${otc.name}`) }),
    });
  await expect(line).toContainText('2.50');
}

async function openPayment(page: Page, mobile: boolean) {
  const surface = mobile
    ? page.getByLabel('Phone payment', { exact: true })
    : page.getByRole('complementary', { name: 'Bill total' });
  await surface.getByRole('button', { name: /^Take payment/ }).click();
  const sheet = page.getByRole('dialog', { name: 'Take payment · 2.50' });
  await expect(sheet.getByRole('group', { name: 'Payment method' })).toBeVisible();
  return sheet;
}

function takePayment(sheet: Locator) {
  return sheet.getByRole('button', { name: 'Take payment', exact: true });
}

async function enterWalletPayer(sheet: Locator) {
  const wallet = sheet.getByRole('group', { name: 'Wallet' });
  await expect(wallet.getByRole('button', { name: 'Easypaisa' })).toHaveCount(0);
  await wallet.getByRole('button', { name: 'JazzCash', exact: true }).click();
  await expect(sheet.getByText(walletDestination, { exact: true })).toBeVisible();
  await sheet.getByLabel('Payer’s name').fill(payerName);
  return sheet.getByLabel('Transaction ID (last 4–6 digits)');
}

async function expectReceipt(page: Page) {
  const preview = page.getByRole('dialog', { name: 'Receipt preview' });
  const region = preview.getByRole('region', { name: /^Receipt \d+ · Counter [A-Z0-9]{4}$/ });
  await expect(region).toBeVisible({ timeout: 15_000 });
  await expect(region).toContainText(otc.name);
  await expect(region).toContainText(otc.batchNumber);
  await expect(region).toContainText('2.50');
  await expect(region).toContainText(/JazzCash/i);
  return {
    preview,
    region,
    number: Number((await region.getAttribute('aria-label'))!.match(/\d+/)![0]),
  };
}

function isProcedure(url: string, name: string) {
  return new URL(url).pathname.split('/api/trpc/')[1]?.split(',').includes(name) ?? false;
}

const walletTender = (saleId: string, amountMinor: number, providerRef: string) => ({
  saleId,
  branchId,
  actorId: cashierId,
  type: 'JAZZCASH',
  amountMinor,
  cashReceivedMinor: null,
  changeGivenMinor: null,
  provider: 'MANUAL_MERCHANT',
  providerRef,
  payerName,
  confirmedById: cashierId,
});
const auditSuccess = { source: 'TRPC', outcome: 'SUCCESS', branchId };

for (const { width, height, mobile } of [
  { width: 1440, height: 900, mobile: false },
  { width: 375, height: 812, mobile: true },
]) {
  test.describe(`Chromium ${width}x${height}`, () => {
    test.use({ viewport: { width, height }, isMobile: mobile, hasTouch: mobile });

    test('cashier settles cash plus wallet and checks a later unconfirmed wallet payment once', async ({
      page,
      context,
      baseURL,
      browserName,
    }) => {
      expect(browserName).toBe('chromium');
      assertLocalApp(baseURL);
      await context.route('**/*', (route) =>
        new URL(route.request().url()).origin === baseURL
          ? route.continue()
          : route.abort('blockedbyclient')
      );
      const since = await prepareJourney();
      const before = await readJourney(since);
      expect(before.sales).toEqual([]);
      expect(before.stock).toEqual([
        { branchId, onHandUnits: expect.any(Number) },
        { branchId: otherBranchId, onHandUnits: otherBranchUnits },
      ]);
      const stockAfter = (sold: number) => [
        { branchId, onHandUnits: before.stock[0]!.onHandUnits - sold },
        before.stock[1],
      ];

      await signInCashier(page);
      await expect(page.getByRole('heading', { name: 'Counter', level: 1 })).toBeVisible();
      const branch = page.getByRole('combobox', { name: 'Branch', exact: true });
      await expect(branch).toBeVisible({ timeout: 30_000 });
      await expect(branch).toHaveValue(branchId);
      await expect(branch.getByRole('option')).toHaveText([branchName]);
      const openingCash = page.getByLabel('Opening cash', { exact: true });
      await expect(openingCash).toBeVisible();
      if ((await openingCash.getAttribute('readonly')) === null) await openingCash.fill('0');
      else await expect(openingCash).toHaveValue('0');
      await page.getByRole('button', { name: 'Open cash drawer', exact: true }).click();
      await expect(
        page.getByRole('status').filter({ hasText: /Cash drawer opened for this counter/i })
      ).toBeVisible();
      await expect(page.getByLabel('Scan or search')).toBeVisible();

      await addOneUnit(page);
      const split = await openPayment(page, mobile);
      await split.getByLabel('Amount', { exact: true }).fill('1.00');
      const cashReceived = split.getByLabel('Cash received', { exact: true });
      await cashReceived.fill('0.50');
      await expect(split.getByRole('alert')).toHaveText(
        'Cash received is less than the payment amount.'
      );
      await expect(takePayment(split)).toBeDisabled();
      await cashReceived.press('Enter');
      const unpaid = await readJourney(since);
      expect(unpaid.tenders).toEqual([]);
      // Adding the line posts its stock movement. Taking money must not post it again.
      expect(unpaid.stock).toEqual(stockAfter(1));

      await cashReceived.fill('1.00');
      await takePayment(split).click();
      const summary = split.getByRole('region', { name: 'Payment summary' });
      await expect(summary.getByRole('group', { name: 'Paid so far' })).toContainText(
        /Cash · Recorded\s*1\.00/
      );
      await expect(summary).toContainText(/Balance due\s*1\.50/);
      const cashOnly = await readJourney(since);
      expect(cashOnly.sales).toEqual([
        { id: expect.any(String), branchId, status: 'OPEN', receiptNumber: null },
      ]);
      const firstSaleId = cashOnly.sales[0]!.id;
      const cash = {
        saleId: firstSaleId,
        branchId,
        actorId: cashierId,
        type: 'CASH',
        amountMinor: 100,
        cashReceivedMinor: 100,
        changeGivenMinor: 0,
        provider: null,
        providerRef: null,
        payerName: null,
        confirmedById: null,
      };
      expect(cashOnly.tenders).toEqual([cash]);
      expect(cashOnly.stock).toEqual(stockAfter(1));

      const splitReference = await enterWalletPayer(split);
      await splitReference.fill('12');
      await expect(splitReference).toHaveAttribute('aria-invalid', 'true');
      await expect(
        split.getByText('Enter 4–6 digits from the payer’s transaction ID.')
      ).toBeVisible();
      await expect(takePayment(split)).toBeDisabled();
      await splitReference.press('Enter');
      expect((await readJourney(since)).tenders).toEqual([cash]);

      await splitReference.fill('4501');
      await takePayment(split).click();
      const first = await expectReceipt(page);
      await expect(first.region).toContainText(/Cash\s*1\.00/i);
      await expect(first.region).toContainText(/JazzCash\s*1\.50/i);
      const splitPaid = await readJourney(since);
      const firstSale = {
        id: firstSaleId,
        branchId,
        status: 'COMPLETED',
        receiptNumber: first.number,
      };
      const splitWallet = walletTender(firstSaleId, 150, '4501');
      expect(splitPaid.sales).toEqual([firstSale]);
      expect(splitPaid.tenders).toEqual([cash, splitWallet]);
      expect(splitPaid.stock).toEqual(stockAfter(1));

      await first.preview.getByRole('button', { name: 'Close', exact: true }).click();
      await addOneUnit(page);
      const second = await openPayment(page, mobile);
      await (await enterWalletPayer(second)).fill('4502');

      // The local app records the manual wallet tender, but Chromium loses its
      // acknowledgement. There is no real provider or wallet account involved.
      const tenderRequests: string[] = [];
      await page.route('**/api/trpc/**', async (route) => {
        const req = route.request();
        if (isProcedure(req.url(), 'pharmacySales.tender') && req.method() === 'POST') {
          tenderRequests.push('POST tender');
          await route.fetch({ maxRedirects: 0 });
          await route.abort('connectionreset');
        } else {
          if (isProcedure(req.url(), 'pharmacySales.tenderOutcome'))
            tenderRequests.push(`${req.method()} outcome`);
          await route.continue();
        }
      });
      await takePayment(second).click();
      await expect(second.getByRole('heading', { name: 'Payment not confirmed' })).toBeVisible({
        timeout: 15_000,
      });
      await expect(takePayment(second)).toBeDisabled();
      await expect(page.getByRole('dialog', { name: 'Receipt preview' })).toHaveCount(0);
      expect(tenderRequests).toEqual(['POST tender']);

      const check = second.getByRole('button', { name: 'Check payment outcome' });
      await check.click();
      const recovered = await expectReceipt(page);
      await expect(recovered.region).toContainText(/JazzCash\s*2\.50/i);
      await expect(recovered.region.getByText(/^cash$/i)).toHaveCount(0);
      expect(recovered.number).not.toBe(first.number);
      expect(tenderRequests).toEqual(['POST tender', 'GET outcome']);

      const final = await readJourney(since);
      expect(final.sales).toEqual([
        firstSale,
        { id: expect.any(String), branchId, status: 'COMPLETED', receiptNumber: recovered.number },
      ]);
      const secondSaleId = final.sales[1]!.id;
      expect(final.tenders.filter(({ saleId }) => saleId === firstSaleId)).toEqual([
        cash,
        splitWallet,
      ]);
      expect(final.tenders.filter(({ saleId }) => saleId === secondSaleId)).toEqual([
        walletTender(secondSaleId, 250, '4502'),
      ]);
      expect(final.tenders).toHaveLength(3);
      expect(final.stock).toEqual(stockAfter(2));
      expect(final.drawer).toEqual([{ saleId: firstSaleId, amountMinor: 100, actorId: cashierId }]);
      expect(final.completion).toEqual([
        { saleId: firstSaleId, branchId, actorId: cashierId, receiptNumber: String(first.number) },
        {
          saleId: secondSaleId,
          branchId,
          actorId: cashierId,
          receiptNumber: String(recovered.number),
        },
      ]);
      expect(final.audit).toEqual([
        expect.objectContaining(auditSuccess),
        { ...auditSuccess, input: '[skipped]' },
        { ...auditSuccess, input: '[skipped]' },
      ]);
    });
  });
}
