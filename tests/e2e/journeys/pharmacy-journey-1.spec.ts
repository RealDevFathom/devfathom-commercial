import { expect, test, type Page } from '@playwright/test';

import { PHARMACY_E2E } from '../pharmacy-counter-fixture';
import {
  adminId,
  branchId,
  cashierId,
  inJourneyTenant,
  localJourneyDatabase,
  organizationId,
  prepareJourney,
  secondBranchId,
  thirdMedicine,
} from './pharmacy-journey-1.fixture';

test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy seed and local app.');

// Use the existing pharmacy E2E seed on a fresh loopback DB and serve the app locally with
// the same DATABASE_URL. Run this file with the root Playwright config, --project=chromium-desktop
// and --workers=1 (both sizes are specified here). Do not share the DB with the counter lane.
const floatMinor = 10_000;
const receivedMinor = 5_000;
const totalMinor = 4_000;
const changeMinor = 1_000;
const money = (minor: number) => (minor / 100).toFixed(2);
const items = [
  { ...PHARMACY_E2E.medicines.otc, search: 'Fathomol', unit: /^Strip of/, units: 10, minor: 2500 },
  { ...PHARMACY_E2E.medicines.syrup, search: 'Fathomcof', unit: /^Unit\b/, units: 1, minor: 300 },
  {
    ...thirdMedicine,
    search: 'Fathomloz',
    unit: /^Box of 4 /,
    units: thirdMedicine.unitsPerPack,
    minor: thirdMedicine.priceMinor,
  },
];

test.describe.configure({ mode: 'default', timeout: 180_000 });

let db: ReturnType<typeof localJourneyDatabase>;
test.beforeAll(async ({ baseURL }) => {
  if (!baseURL || !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(baseURL).hostname)) {
    throw new Error('This journey requires the local application.');
  }
  db = localJourneyDatabase();
  await db.connect();
  await prepareJourney(db);
});
test.afterAll(async () => {
  await db?.end();
});

async function signInAtCounter(page: Page, email: string) {
  const counter = `/pharmacy/counter?branchId=${branchId}`;
  await page.goto(`/login?callbackUrl=${encodeURIComponent(counter)}`);
  const password = page.getByRole('textbox', { name: 'Password', exact: true });
  const signIn = page.getByRole('button', { name: 'Sign in', exact: true });
  const secret = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!secret) throw new Error('Missing the synthetic pharmacy seed password.');
  // Toggling visibility proves the form is hydrated before submitting credentials.
  await expect(async () => {
    if ((await password.getAttribute('type')) === 'password') {
      await page.getByRole('button', { name: 'Show password' }).click();
    }
    await expect(password).toHaveAttribute('type', 'text', { timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  await page.getByLabel('Email', { exact: true }).fill(email);
  await password.fill(secret);
  await page.getByRole('button', { name: 'Hide password' }).click();
  await signIn.click();
  await expect(page).toHaveURL(new RegExp(`/pharmacy/counter[?]branchId=${branchId}$`), {
    timeout: 90_000,
  });
  await expect(page.getByRole('heading', { name: 'Counter', exact: true, level: 1 })).toBeVisible();
  await expect(page.getByRole('status', { name: 'Loading pharmacy counter' })).toBeHidden({
    timeout: 60_000,
  });
}

function stockAtBranches() {
  return inJourneyTenant(db, async (tx) => {
    const { rows } = await tx.query<{
      branchId: string;
      inventoryLotId: string;
      onHandUnits: number;
      manufacturingBatchId: string;
    }>(
      `SELECT b."branchId", b."inventoryLotId", b."onHandUnits", l."manufacturingBatchId"
      FROM pharmacy_stock_balances b
      JOIN pharmacy_inventory_lots l
        ON (l."organizationId", l."branchId", l.id) = (b."organizationId", b."branchId", b."inventoryLotId")
      WHERE b."organizationId" = $1 AND b."branchId" = ANY($2) AND b.disposition = 'AVAILABLE'
        AND l."manufacturingBatchId" = ANY($3)
      ORDER BY b."branchId", b."inventoryLotId"`,
      [organizationId, [branchId, secondBranchId], items.map(({ batchId }) => batchId)]
    );
    return rows;
  });
}

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 375, height: 812 },
]) {
  test(`Journey 1 — cashier opens a float shift, takes cash and prints (${viewport.width}×${viewport.height})`, async ({
    page,
    context,
    browserName,
  }) => {
    expect(browserName).toBe('chromium');
    await page.setViewportSize(viewport);
    await context.addInitScript(() => {
      // Stop at the OS boundary. The real popup must render the receipt and call print().
      if (location.pathname === '/pharmacy/counter/print-window.html') {
        window.print = () => {
          document.documentElement.dataset.journeyPrintRequested = 'true';
        };
      }
    });

    const stockBefore = await stockAtBranches();
    expect(stockBefore.filter((row) => row.branchId === branchId)).toHaveLength(3);
    expect(stockBefore.filter((row) => row.branchId === secondBranchId)).toMatchObject([
      { onHandUnits: 28, manufacturingBatchId: thirdMedicine.batchId },
    ]);
    const openingCash = page.getByLabel('Opening cash', { exact: true });
    const openDrawer = page.getByRole('button', { name: 'Open cash drawer', exact: true });
    const search = page.getByLabel('Scan or search', { exact: true });

    await test.step('Refuse a cashier declaring a float on a brand-new drawer', async () => {
      await signInAtCounter(page, PHARMACY_E2E.cashierEmail);
      await expect(
        page.getByText(/Ask a manager or owner to declare any opening float/)
      ).toBeVisible();
      await expect(openingCash).toHaveValue('');
      await openingCash.fill(money(floatMinor));
      await openDrawer.click();
      await expect(
        page.getByText('Only a manager or owner can open with a float.', { exact: false })
      ).toBeVisible();
      await expect(search).toHaveCount(0);
    });

    const deviceId = await page.evaluate(() =>
      localStorage.getItem('devfathom.pharmacy.counter.device')
    );
    expect(deviceId).toMatch(/^counter-/);
    const deviceScope = [organizationId, branchId, deviceId];
    expect(
      await inJourneyTenant(db, (tx) =>
        tx.query(
          `SELECT id FROM pharmacy_drawer_sessions
        WHERE "organizationId" = $1 AND "branchId" = $2 AND "deviceId" = $3`,
          deviceScope
        )
      )
    ).toMatchObject({ rowCount: 0 });

    await test.step('Manager sets up the drawer and leaves the counted float for the cashier', async () => {
      const adminEmail = process.env.PHARMACY_E2E_ADMIN_EMAIL;
      if (!adminEmail) throw new Error('Missing the synthetic pharmacy administrator.');
      // Change the signed-in user, not the physical counter identity in site storage.
      await context.clearCookies();
      await signInAtCounter(page, adminEmail);
      await openingCash.fill(money(floatMinor));
      await openDrawer.click();
      const firstShift = page.getByRole('region', { name: /^Your shift · shift 1/ });
      await firstShift.getByRole('button', { name: 'Close shift', exact: true }).click();
      const close = firstShift.getByRole('form', { name: 'Close shift 1' });
      await expect(close.getByText('Cash expected in the drawer: PKR 100.00')).toBeVisible();
      await close.getByLabel('Cash counted (PKR)', { exact: true }).fill(money(floatMinor));
      await close.getByRole('button', { name: 'Close shift', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Open the next shift' })).toBeVisible();
    });

    await test.step('Cashier counts the handover float and opens their own shift', async () => {
      await context.clearCookies();
      await signInAtCounter(page, PHARMACY_E2E.cashierEmail);
      const shift = page.getByRole('form', { name: 'Open the next shift' });
      await expect(shift.getByText(/Shift 1 closed with PKR 100\.00 counted/)).toBeVisible();
      await expect(search).toHaveCount(0);
      await shift.getByLabel('Cash counted in the drawer (PKR)').fill(money(floatMinor));
      await expect(shift.getByText('Matches what the last shift left.')).toBeVisible();
      await shift.getByRole('button', { name: 'Open shift', exact: true }).click();
      await expect(page.getByRole('region', { name: /^Your shift · shift 2/ })).toBeVisible();
      await expect(search).toBeEditable();
    });

    await test.step('Search and add three different OTC products to one bill', async () => {
      const cart = page.getByRole('table', { name: 'Cart lines' });
      for (const item of items) {
        await search.fill(item.search);
        const results = page.getByRole('list', { name: 'Search results' });
        const match = results.getByRole('button', { name: new RegExp(`^${item.search}`) });
        await expect(match).toBeVisible();
        await expect(match).toContainText('Over the counter');
        await results
          .getByRole('button', {
            name: new RegExp(`^Quantity or batch first: ${item.search}`),
          })
          .click();
        const nextLine = page.getByRole('region', { name: 'Next line' });
        await expect(nextLine).toContainText(item.batchNumber);
        const unit = nextLine.getByRole('radio', { name: item.unit });
        await unit.click();
        await expect(unit).toHaveAttribute('aria-checked', 'true');
        await nextLine.getByRole('button', { name: /^Add to cart/ }).click();
        const line = cart.getByRole('row').filter({
          has: page.getByRole('rowheader', { name: new RegExp(`^${item.name}`) }),
        });
        await expect(line.getByText(money(item.minor), { exact: true }).first()).toBeVisible();
      }
      await expect(cart.getByRole('rowheader')).toHaveCount(3);
    });

    const receiptDialog = page.getByRole('dialog', { name: 'Receipt preview', exact: true });
    const receipt = receiptDialog.getByRole('region', {
      name: /^Receipt \d+ · Counter [A-Z0-9]{4}$/,
    });
    await test.step('Refuse short cash, then take PKR 50 and show PKR 10 change', async () => {
      const paymentArea =
        viewport.width < 1024
          ? page.locator('[aria-label="Phone payment"]')
          : page.getByRole('complementary', { name: 'Bill total' });
      await paymentArea.getByRole('button', { name: /^Take payment/ }).click();
      const sheet = page.getByRole('dialog', { name: `Take payment · ${money(totalMinor)}` });
      const cash = sheet.getByLabel('Cash received', { exact: true });
      const take = sheet.getByRole('button', { name: 'Take payment', exact: true });
      await expect(sheet.getByRole('button', { name: 'Cash', exact: true })).toHaveAttribute(
        'aria-pressed',
        'true'
      );
      await cash.fill('39.99');
      await expect(
        sheet
          .getByRole('alert')
          .filter({ hasText: 'Cash received is less than the payment amount.' })
      ).toBeVisible();
      await expect(cash).toHaveAttribute('aria-invalid', 'true');
      await expect(take).toBeDisabled();
      await expect(receipt).toHaveCount(0);
      expect(
        await inJourneyTenant(db, (tx) =>
          tx.query(
            `SELECT id FROM pharmacy_tenders
          WHERE "organizationId" = $1 AND "branchId" = $2 AND "deviceId" = $3`,
            deviceScope
          )
        )
      ).toMatchObject({ rowCount: 0 });

      await cash.fill(money(receivedMinor));
      await expect(sheet.getByText('Change', { exact: true }).locator('..')).toContainText(
        money(changeMinor)
      );
      await take.click();
      await expect(receipt).toBeVisible();
      await expect(receiptDialog.getByRole('heading', { name: 'Payment recorded' })).toBeVisible();
      await expect(
        receiptDialog.getByRole('region', { name: 'Change due' }).getByText(money(changeMinor), {
          exact: true,
        })
      ).toBeVisible();
      for (const { name, batchNumber } of items) {
        await expect(receipt.getByRole('listitem').filter({ hasText: name })).toContainText(
          batchNumber
        );
      }
    });

    const receiptNumber = Number(
      (await receipt.getAttribute('aria-label'))?.match(/^Receipt (\d+)/)?.[1]
    );
    expect(receiptNumber).toBeGreaterThan(0);
    await test.step('Print the issued receipt through the browser handoff', async () => {
      const [popup, dispatch] = await Promise.all([
        context.waitForEvent('page', { timeout: 20_000 }),
        page.waitForResponse(
          (response) =>
            response.request().method() === 'POST' &&
            new URL(response.url()).pathname
              .split('/api/trpc/')[1]
              ?.split(',')
              .includes('pharmacySales.counterReceiptBrowserPrintDispatched'),
          { timeout: 20_000 }
        ),
        receiptDialog.getByRole('button', { name: 'Print receipt', exact: true }).click(),
      ]);
      await expect(popup).toHaveURL(/\/pharmacy\/counter\/print-window\.html/);
      await expect(popup.locator('html')).toHaveAttribute('data-journey-print-requested', 'true');
      const paper = popup.locator('body');
      await expect(paper).toContainText(`Receipt: ${receiptNumber}`);
      for (const { name, batchNumber } of items) {
        await expect(paper).toContainText(name);
        await expect(paper).toContainText(batchNumber);
      }
      await expect(paper).toContainText(`Cash received: ${money(receivedMinor)}`);
      await expect(paper).toContainText(`Change: ${money(changeMinor)}`);
      expect(dispatch.ok()).toBe(true);
      await expect(popup.getByRole('button', { name: 'Close', exact: true })).toBeVisible();
      // Closing the popup is cleanup. Its button can destroy the target before click resolves.
      await popup.close();
    });

    await test.step('Verify stock, cash and the durable audit on the same receipt and shift', async () => {
      const stockAfter = await stockAtBranches();
      expect(stockAfter).toEqual(
        stockBefore.map((row) => ({
          ...row,
          onHandUnits:
            row.onHandUnits -
            (row.branchId === branchId
              ? items.find((item) => item.batchId === row.manufacturingBatchId)!.units
              : 0),
        }))
      );

      await inJourneyTenant(db, async (tx) => {
        const { rows: drawers } = await tx.query<{ id: string }>(
          `SELECT id, status, "openingFloatMinor", "openedByActorId", "operatingCashierId", "cashShifts"
             FROM pharmacy_drawer_sessions
            WHERE "organizationId" = $1 AND "branchId" = $2 AND "deviceId" = $3`,
          deviceScope
        );
        expect(drawers).toMatchObject([
          {
            status: 'OPEN',
            openingFloatMinor: floatMinor,
            openedByActorId: adminId,
            operatingCashierId: cashierId,
            cashShifts: true,
          },
        ]);
        const drawerId = drawers[0]!.id;
        const { rows: shifts } = await tx.query<{ id: string }>(
          `SELECT id, status, "cashierId", "openedByActorId", "openingFloatMinor", "openingDifferenceMinor"
             FROM pharmacy_cash_shifts
            WHERE "organizationId" = $1 AND "branchId" = $2 AND "drawerSessionId" = $3 AND sequence = 2`,
          [organizationId, branchId, drawerId]
        );
        expect(shifts).toMatchObject([
          {
            status: 'OPEN',
            cashierId,
            openedByActorId: cashierId,
            openingFloatMinor: floatMinor,
            openingDifferenceMinor: 0,
          },
        ]);
        const shiftId = shifts[0]!.id;
        const { rows: sales } = await tx.query<{ id: string }>(
          `SELECT id, status, "createdByUserId" FROM pharmacy_sales
            WHERE "organizationId" = $1 AND "branchId" = $2 AND "receiptDeviceId" = $3
              AND "receiptNumber" = $4`,
          [...deviceScope, receiptNumber]
        );
        expect(sales).toMatchObject([{ status: 'COMPLETED', createdByUserId: cashierId }]);
        const saleScope = [organizationId, branchId, sales[0]!.id];
        const { rows: completions } = await tx.query(
          `SELECT "actorId", payload FROM pharmacy_sale_events
            WHERE "organizationId" = $1 AND "branchId" = $2 AND "saleId" = $3 AND kind = 'COMPLETED'`,
          saleScope
        );
        expect(completions).toMatchObject([
          {
            actorId: cashierId,
            payload: { receiptNumber, deviceId },
          },
        ]);
        const { rows: lines } = await tx.query<{ medicineId: string }>(
          `SELECT "medicineId", quantity, "canonicalUnits", "grossMinor" FROM pharmacy_sale_lines
            WHERE "organizationId" = $1 AND "branchId" = $2 AND "saleId" = $3`,
          saleScope
        );
        expect(lines).toHaveLength(3);
        for (const item of items) {
          expect(lines.find((line) => line.medicineId === item.id)).toMatchObject({
            quantity: 1,
            canonicalUnits: item.units,
            grossMinor: item.minor,
          });
        }
        const { rows: tenders } = await tx.query(
          `SELECT type, "amountMinor", "cashReceivedMinor", "changeGivenMinor", "actorId", "drawerSessionId", "shiftId"
             FROM pharmacy_tenders WHERE "organizationId" = $1 AND "branchId" = $2 AND "saleId" = $3`,
          saleScope
        );
        expect(tenders).toMatchObject([
          {
            type: 'CASH',
            amountMinor: totalMinor,
            cashReceivedMinor: receivedMinor,
            changeGivenMinor: changeMinor,
            actorId: cashierId,
            drawerSessionId: drawerId,
            shiftId,
          },
        ]);
        const { rows: movements } = await tx.query(
          `SELECT kind, "amountMinor", "actorId" FROM pharmacy_drawer_movements
            WHERE "organizationId" = $1 AND "drawerSessionId" = $2 ORDER BY "createdAt"`,
          [organizationId, drawerId]
        );
        expect(movements).toEqual([
          { kind: 'OPENING_FLOAT', amountMinor: floatMinor, actorId: adminId },
          { kind: 'CASH_SALE', amountMinor: totalMinor, actorId: cashierId },
        ]);
        const { rows: shiftAudit } = await tx.query(
          `SELECT "actorId", "targetType", outcome, metadata FROM audit_logs
            WHERE "organizationId" = $1 AND "targetId" = $2 AND action = 'pharmacy.cashShift.open'`,
          [organizationId, shiftId]
        );
        expect(shiftAudit).toMatchObject([
          {
            actorId: cashierId,
            targetType: 'PharmacyCashShift',
            outcome: 'SUCCESS',
            metadata: { drawerSessionId: drawerId, openingFloatMinor: floatMinor },
          },
        ]);
        const { rows: dispatches } = await tx.query(
          `SELECT "actorId", locale FROM pharmacy_receipt_print_dispatches
            WHERE "organizationId" = $1 AND "branchId" = $2 AND "saleId" = $3`,
          saleScope
        );
        expect(dispatches).toEqual([{ actorId: cashierId, locale: 'en' }]);
      });
    });
  });
}
