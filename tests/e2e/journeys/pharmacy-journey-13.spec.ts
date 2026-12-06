import { expect as playwrightExpect, test, type Page } from '@playwright/test';

import { PHARMACY_E2E, PHARMACY_E2E_EXPECTED } from '../pharmacy-counter-fixture';
import { journeyDatabase, seedJourney13 } from './pharmacy-journey-13.fixture';

const expect = playwrightExpect.configure({ timeout: 15_000 });
const otc = PHARMACY_E2E.medicines.otc;
const saleMinor = 2_500;
const floatMinor = 10_000;
const expectedMinor = 12_500;
const countedMinor = 12_350;
const varianceMinor = -150;
const shiftNote = 'Drawer recount was PKR 1.50 short.';
const dayNote = 'Nightly close confirmed the counted shift shortage.';

test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the isolated, seeded pharmacy E2E lane');
test.use({ actionTimeout: 15_000 });

async function signIn(page: Page, email: string, counter: string) {
  await page.goto(`/login?callbackUrl=${encodeURIComponent(counter)}`);
  // The toggle changing the input type proves the client form is hydrated before submit.
  const password = page.getByLabel('Password', { exact: true });
  await expect(async () => {
    if ((await password.getAttribute('type')) === 'password') {
      await page.getByRole('button', { name: 'Show password' }).click();
    }
    await expect(password).toHaveAttribute('type', 'text', { timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  await page.getByLabel('Email', { exact: true }).fill(email);
  await password.fill(process.env.PHARMACY_E2E_ADMIN_PASSWORD!);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();

  await expect(page).toHaveURL((url) => url.pathname + url.search === counter, { timeout: 60_000 });
}

// Both Chromium projects in playwright.config.ts run this journey. Each uses a
// different assigned branch because a day close is immutable; use a fresh,
// seeded disposable database for each complete two-project run.
test('journey 13: a manager records a short shift and carries the count into day close', async ({
  page,
  context,
  browserName,
  baseURL,
  isMobile,
}) => {
  test.setTimeout(180_000);
  expect(browserName).toBe('chromium');
  const origin = new URL(baseURL!);
  expect(origin.hostname).toMatch(/^(127\.0\.0\.1|(?:[a-z0-9-]+\.)*localhost|\[::1\])$/);
  const viewport = isMobile ? { width: 375, height: 812 } : { width: 1440, height: 900 };
  await page.setViewportSize(viewport);

  const { organizationId, branch, otherBranch, manager, lotId } = await seedJourney13(isMobile);
  const counter = `/pharmacy/counter?branchId=${branch.id}`;
  const dayClose = `/pharmacy/counter/close?branch=${branch.id}`;
  const scope = [organizationId, branch.id];
  const scan = page.getByLabel('Scan or search', { exact: true });

  const receiptNumber =
    await test.step('Open the drawer and sell one strip for PKR 25.00 in cash', async () => {
      await signIn(page, manager.email, counter);
      await expect(page.getByRole('heading', { name: 'Counter', level: 1 })).toBeVisible();

      await page.getByLabel('Opening cash', { exact: true }).fill('100.00');
      await page.getByRole('button', { name: 'Open drawer', exact: true }).click();
      await expect(page.getByText(/Your shift · shift 1/)).toBeVisible();

      await scan.fill(otc.brandName);
      const results = page.getByRole('list', { name: 'Search results' });
      await results
        .getByRole('button', { name: `Quantity or batch first: ${otc.brandName}`, exact: true })
        .click();
      const line = page.getByRole('region', { name: 'Next line' });
      await expect(line).toContainText(otc.brandName);
      await line.getByRole('radio', { name: /^Strip\b/ }).click();
      await expect(line.getByLabel('Quantity', { exact: true })).toHaveValue('1');
      await line.getByRole('button', { name: /^Add to cart\b/ }).click();

      const cart = page.getByRole('table', { name: 'Cart lines' });
      await expect(cart.getByRole('row').filter({ hasText: otc.name })).toContainText(
        PHARMACY_E2E_EXPECTED.otcStripPrice
      );
      const paymentArea = isMobile
        ? page.getByLabel('Phone payment', { exact: true })
        : page.getByRole('complementary', { name: 'Bill total' });
      await paymentArea.getByRole('button', { name: /^Take payment/ }).click();
      const payment = page.getByRole('dialog', { name: /^Take payment/ });
      await expect(payment.getByLabel('Cash received')).toHaveValue(
        PHARMACY_E2E_EXPECTED.otcStripPrice
      );
      await payment.getByRole('button', { name: 'Take payment', exact: true }).click();

      const receipt = page.getByRole('region', { name: /^Receipt \d+ · Counter [A-Z0-9]{4}$/ });
      await expect(receipt).toBeVisible();
      await expect(receipt).toContainText(otc.name);
      await expect(receipt).toContainText(otc.batchNumber);
      return Number((await receipt.getAttribute('aria-label'))!.match(/^Receipt (\d+)/)![1]);
    });

  const businessDate =
    await test.step('Day close refuses to lock this branch while its shift is open', async () => {
      await page.goto(dayClose);
      await expect(page.getByRole('heading', { name: 'Day close', exact: true })).toBeVisible();
      const picker = page.getByRole('combobox', { name: 'Branch', exact: true });
      await expect(picker).toHaveValue(branch.id);
      await expect(picker.getByRole('option')).toHaveText([branch.name]);
      await expect(picker.getByRole('option', { name: otherBranch.name, exact: true })).toHaveCount(
        0
      );
      await page.getByRole('checkbox', { name: /^I have counted every drawer/ }).check();
      const closeButton = page.getByRole('button', { name: 'Close and lock day' });
      await expect(closeButton).toBeDisabled();
      await expect(closeButton).toHaveAccessibleDescription(/Close the open shift first/);
      const date = await page.getByLabel('Business date', { exact: true }).inputValue();
      expect(date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      return date;
    });

  await test.step('Shift close refuses a short count without a note, then saves the explained shortage', async () => {
    await page.goto(counter);
    await page.getByRole('button', { name: 'Close shift', exact: true }).click();
    const form = page.getByRole('form', { name: 'Close shift 1', exact: true });
    await expect(form.getByText('Cash expected in the drawer: PKR 125.00')).toBeVisible();
    await form.getByLabel('Cash counted (PKR)', { exact: true }).fill('123.50');
    await expect(form.getByText('Short PKR 1.50', { exact: true })).toBeVisible();
    const note = form.getByLabel('Why the count differs');
    const submit = form.getByRole('button', { name: 'Close shift', exact: true });
    await submit.click();
    await expect(note).toHaveAttribute('aria-invalid', 'true');

    await journeyDatabase(async (db) => {
      const shift = await db.query(
        `SELECT status,"countedCashMinor","varianceMinor" FROM pharmacy_cash_shifts
         WHERE "organizationId"=$1 AND "branchId"=$2 AND "businessDate"=$3`,
        [...scope, businessDate]
      );
      expect(shift.rows).toEqual([{ status: 'OPEN', countedCashMinor: null, varianceMinor: null }]);
      const day = await db.query(
        `SELECT id FROM pharmacy_daily_closes
         WHERE "organizationId"=$1 AND "branchId"=$2 AND "businessDate"=$3`,
        [...scope, businessDate]
      );
      expect(day.rows).toEqual([]);
    });

    await note.fill(shiftNote);
    await submit.click();
    await expect(form).toHaveCount(0);
    const nextShift = page.getByRole('form', { name: 'Open the next shift' });
    await expect(nextShift).toContainText('Shift 1 closed with PKR 123.50 counted.');
    await expect(scan).toHaveCount(0);
  });

  // Keep the Counter open so the bug check sees the live report, not a refreshed cache.
  const closePage = await context.newPage();
  await closePage.setViewportSize(viewport);
  const closeButton = closePage.getByRole('button', { name: 'Close and lock day' });
  await test.step('Day close uses the saved shift count and still shows the variance after reload', async () => {
    await closePage.goto(dayClose);
    await expect(closePage.getByTestId('Expected cash')).toHaveText('125.00');
    await expect(closePage.getByTestId('Counted cash')).toHaveText('123.50');
    await expect(closePage.getByTestId('Variance')).toHaveText('-1.50');
    await expect(
      closePage.getByText(/closes on its last shift's count: PKR 123\.50/)
    ).toBeVisible();
    await expect(closePage.getByLabel(/Counted cash for drawer/)).toHaveCount(0);
    const shiftTotals = closePage.getByLabel('Shift totals', { exact: true });
    await expect(shiftTotals.getByText('Cash taken', { exact: true }).locator('..')).toContainText(
      'PKR 25.00'
    );
    await expect(
      shiftTotals.getByText('Cash over or short, all shifts', { exact: true }).locator('..')
    ).toContainText('Short PKR 1.50');

    await closePage.getByRole('checkbox', { name: /^I have counted every drawer/ }).check();
    await expect(closeButton).toBeDisabled();
    await expect(closeButton).toHaveAccessibleDescription(/Add a variance note/);
    await closePage.getByLabel('Variance note', { exact: false }).fill(dayNote);
    await closeButton.click();
    const locked = closePage.getByText(
      'Day closed. New tenders and drawer changes for this business date are blocked.',
      { exact: true }
    );
    await expect(locked).toBeVisible();
    await closePage.reload();
    await expect(locked).toBeVisible();
    await expect(closePage.getByTestId('Variance')).toHaveText('-1.50');
    await expect(closePage.getByText(`Variance note: ${dayNote}`, { exact: true })).toBeVisible();
    await expect(closePage.getByText(`Note: ${shiftNote}`, { exact: true })).toBeVisible();
  });

  await test.step('The locked business date refuses new trading on the counter', async () => {
    await closePage.goto(counter);
    await expect(closePage.getByRole('status', { name: 'Business day closed' })).toBeVisible();
    await expect(closePage.getByLabel('Opening cash', { exact: true })).toHaveCount(0);
    await expect(closePage.getByLabel('Scan or search', { exact: true })).toHaveCount(0);
  });

  await test.step('Verify stock, payment, drawer, close and audit in the disposable database', async () => {
    await journeyDatabase(async (db) => {
      const stock = await db.query(
        `SELECT "onHandUnits" FROM pharmacy_stock_balances
         WHERE "organizationId"=$1 AND "branchId"=$2 AND "inventoryLotId"=$3
           AND disposition='AVAILABLE'`,
        [...scope, lotId]
      );
      expect(stock.rows).toEqual([{ onHandUnits: otc.onHandUnits - 10 }]);
      const movements = await db.query(
        `SELECT "quantityUnits" FROM pharmacy_stock_movements
         WHERE "organizationId"=$1 AND "branchId"=$2 AND "inventoryLotId"=$3 AND kind='SALE'`,
        [...scope, lotId]
      );
      expect(movements.rows).toEqual([{ quantityUnits: -10 }]);

      const shifts = await db.query<{ id: string; drawerSessionId: string }>(
        `SELECT id,"drawerSessionId",sequence,status,"cashierId","closedByActorId",
                "openingFloatMinor","expectedCashMinor","countedCashMinor","varianceMinor","varianceNote"
         FROM pharmacy_cash_shifts WHERE "organizationId"=$1 AND "branchId"=$2 AND "businessDate"=$3`,
        [...scope, businessDate]
      );
      expect(shifts.rows).toEqual([
        expect.objectContaining({
          sequence: 1,
          status: 'CLOSED',
          cashierId: manager.id,
          closedByActorId: manager.id,
          openingFloatMinor: floatMinor,
          expectedCashMinor: expectedMinor,
          countedCashMinor: countedMinor,
          varianceMinor,
          varianceNote: shiftNote,
        }),
      ]);
      const shift = shifts.rows[0]!;
      const tenders = await db.query(
        `SELECT sale."receiptNumber",sale.status,tender.type,tender."amountMinor",
                tender."cashReceivedMinor",tender."changeGivenMinor",tender."shiftId",tender."drawerSessionId"
         FROM pharmacy_tenders tender
         JOIN pharmacy_sales sale ON sale."organizationId"=tender."organizationId" AND sale.id=tender."saleId"
         WHERE tender."organizationId"=$1 AND tender."branchId"=$2 AND tender."businessDate"=$3`,
        [...scope, businessDate]
      );
      expect(tenders.rows).toEqual([
        {
          receiptNumber,
          status: 'COMPLETED',
          type: 'CASH',
          amountMinor: saleMinor,
          cashReceivedMinor: saleMinor,
          changeGivenMinor: 0,
          shiftId: shift.id,
          drawerSessionId: shift.drawerSessionId,
        },
      ]);

      const drawers = await db.query(
        `SELECT id,status,"openingFloatMinor","countedCashMinor","closedByActorId"
         FROM pharmacy_drawer_sessions WHERE "organizationId"=$1 AND "branchId"=$2 AND "businessDate"=$3`,
        [...scope, businessDate]
      );
      expect(drawers.rows).toEqual([
        {
          id: shift.drawerSessionId,
          status: 'CLOSED',
          openingFloatMinor: floatMinor,
          countedCashMinor: countedMinor,
          closedByActorId: manager.id,
        },
      ]);
      const closes = await db.query(
        `SELECT sequence,"actorId","netSalesMinor","refundTotalMinor",
                "cashExpectedMinor","cashCountedMinor","cashVarianceMinor",reason
         FROM pharmacy_daily_closes WHERE "organizationId"=$1 AND "branchId"=$2 AND "businessDate"=$3`,
        [...scope, businessDate]
      );
      expect(closes.rows).toEqual([
        {
          sequence: 1,
          actorId: manager.id,
          netSalesMinor: saleMinor,
          refundTotalMinor: 0,
          cashExpectedMinor: expectedMinor,
          cashCountedMinor: countedMinor,
          cashVarianceMinor: varianceMinor,
          reason: dayNote,
        },
      ]);

      const audit = await db.query(
        `SELECT "actorId",outcome,metadata FROM audit_logs
         WHERE "organizationId"=$1 AND "targetId"=$2 AND "targetType"='PharmacyCashShift'
           AND action='pharmacy.cashShift.close'`,
        [organizationId, shift.id]
      );
      expect(audit.rows).toEqual([
        {
          actorId: manager.id,
          outcome: 'SUCCESS',
          metadata: expect.objectContaining({
            branchId: branch.id,
            drawerSessionId: shift.drawerSessionId,
            cashierId: manager.id,
            expectedMinor,
            countedMinor,
            varianceMinor,
            approval: null,
          }),
        },
      ]);
    });
  });
  await test.step('The live Counter report must show the closed shortage without a reload', async () => {
    const report = page.getByRole('region', { name: `Shift 1 · ${manager.name}`, exact: true });
    await expect(report).toBeVisible();
    // Develop bug: LastShiftReport reuses CloseShift's fresh OPEN query. The close callback
    // only invalidates drawerStatus (counter-console.tsx:4770), not shiftReport
    // (counter-cash-shift-panel.tsx:130). Mark only this assertion after day/DB checks so
    // a regression elsewhere is still unexpected. Remove when the live report refreshes.
    test.fail(true, 'The Counter report stays Open after the shortage was saved');
    await expect(report.getByText('Closed · Short PKR 1.50', { exact: true })).toBeVisible();
  });
});
