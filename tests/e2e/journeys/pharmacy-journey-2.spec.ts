import { expect as playwrightExpect, type Page } from '@playwright/test';

import { PHARMACY_E2E } from '../pharmacy-counter-fixture';
import { expiredBatch, journeySnapshot, secondBranch, test } from './pharmacy-journey-2.fixture';

// Run both Chromium projects of playwright.config.ts against the running local
// app after preflight-pharmacy-e2e.ts and seed-pharmacy-e2e.ts, with
// PHARMACY_E2E=1 and PLAYWRIGHT_BASE_URL set to the local seed's tenant origin.
const expect = playwrightExpect.configure({ timeout: 15_000 });
const { organizationId, branchId, branchName, cashierId, cashierEmail } = PHARMACY_E2E;
const otc = PHARMACY_E2E.medicines.otc;
const unknownBarcode = '2000000000008';
const price = '250.00';
const cash = '300.00';
const change = '50.00';

async function signIn(page: Page) {
  await page.goto('/login');
  const password = page.getByLabel('Password', { exact: true });
  // The reveal control proves the login form has hydrated before submitting.
  await expect(async () => {
    if ((await password.getAttribute('type')) === 'password')
      await page.getByRole('button', { name: 'Show password' }).click();
    await expect(password).toHaveAttribute('type', 'text', { timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  await page.getByLabel('Email', { exact: true }).fill(cashierEmail);
  await password.fill(process.env.PHARMACY_E2E_ADMIN_PASSWORD!);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard(?:[/?]|$)/, { timeout: 75_000 });
  // Dashboard PR #2437 targets owners. Recheck this staff landing after it lands.
  await expect(page.getByRole('heading', { name: 'Your work today', exact: true })).toBeVisible();
}

async function scan(page: Page, barcode: string) {
  const field = page.getByRole('textbox', { name: 'Scan or search', exact: true });
  await field.focus();
  await expect(field).toBeFocused();
  // A keyboard-wedge scanner sends the barcode digits followed by Enter.
  await page.keyboard.insertText(barcode);
  await expect(field).toHaveValue(barcode);
  await field.press('Enter');
}

test.describe('pharmacy journey 2', () => {
  test.skip(
    process.env.PHARMACY_E2E !== '1',
    'Requires the isolated seeded pharmacy database and local app.'
  );
  test.setTimeout(120_000);

  test('cashier refuses two scans, then sells the in-date pack for cash', async ({
    page,
    journey,
  }, testInfo) => {
    const phone = testInfo.project.name === 'mobile-chromium';
    await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1440, height: 900 });
    const before = await journey.read(journeySnapshot);
    expect(before.fresh).toBeGreaterThanOrEqual(otc.unitsPerPack);
    expect(before.expired).toBe(otc.unitsPerPack);
    expect(before.second).toBe(3 * otc.unitsPerPack);

    await test.step('Sign in as the cashier and open the selling branch drawer', async () => {
      await signIn(page);
      await page.goto('/pharmacy/counter');
      await expect(page.getByRole('heading', { name: 'Counter', level: 1 })).toBeVisible();
      const branch = page.getByLabel('Branch', { exact: true });
      await expect(branch.getByRole('option')).toHaveText([branchName, secondBranch.name]);
      await branch.selectOption({ label: branchName });
      await expect(branch).toHaveValue(branchId);
      const openingCash = page.getByLabel('Opening cash', { exact: true });
      await expect(openingCash).toBeEnabled();
      if ((await openingCash.getAttribute('readonly')) === null) await openingCash.fill('0');
      await expect(openingCash).toHaveValue('0');
      await page.getByRole('button', { name: 'Open cash drawer', exact: true }).click();
      await expect(
        page.getByRole('status').filter({ hasText: 'Cash drawer opened for this counter.' })
      ).toBeVisible();
    });

    const emptyBill = page.getByRole('heading', { name: 'Start a bill', exact: true });
    const cart = page.getByRole('table', { name: 'Cart lines' });
    const pay = (
      phone
        ? page.locator('[aria-label="Phone payment"]')
        : page.getByRole('complementary', { name: 'Bill total' })
    ).getByRole('button', { name: /^Take payment/ });

    const expectNoSale = async () => {
      await expect(emptyBill).toBeVisible();
      await expect(cart).toHaveCount(0);
      await expect(pay).toBeDisabled();
      expect(await journey.read(journeySnapshot)).toEqual(before);
    };

    await test.step('Refuse an unknown barcode in plain words', async () => {
      await scan(page, unknownBarcode);
      await expect(
        page.getByText(`Nothing in this catalog matches “${unknownBarcode}”.`, { exact: true })
      ).toBeVisible();
      await expectNoSale();
    });

    await test.step('Refuse the expired shelf barcode even though this medicine has fresh stock', async () => {
      await page.getByRole('textbox', { name: 'Scan or search', exact: true }).clear();
      await scan(page, journey.expiredBarcode);
      await expect(
        page.getByRole('alert').filter({
          hasText: `Batch ${expiredBatch.number} on this shelf label cannot be sold: it has expired. Remove the sticker and check the shelf.`,
        })
      ).toBeVisible();
      await expectNoSale();
    });

    const receiptNumber =
      await test.step('Scan the fresh product barcode, take cash and read the receipt', async () => {
        await page.getByRole('textbox', { name: 'Scan or search', exact: true }).clear();
        await scan(page, otc.barcode);
        const line = cart.getByRole('row').filter({ hasText: otc.name });
        await expect(line).toHaveCount(1);
        // PR #2392 changes payment details and unknown-scan presentation. Recheck
        // those locators after it lands. Its ordinary box scan still uses the pack.
        await expect(line).toContainText('1 × pack');
        await expect(line).toContainText(otc.batchNumber);
        await expect(line).toContainText(price);
        await pay.click();
        const payment = page.getByRole('dialog', { name: /^Take payment/ });
        await expect(payment).toBeVisible();
        const cashReceived = payment.getByLabel('Cash received');
        await expect(cashReceived).toHaveValue(price);
        await cashReceived.fill(cash);
        await expect(payment.getByText('Change', { exact: true }).locator('..')).toContainText(
          change
        );
        await payment.getByRole('button', { name: 'Take payment', exact: true }).click();

        const receipt = page.getByRole('region', { name: /^Receipt \d+ · Counter [A-Z0-9]{4}$/ });
        await expect(receipt).toBeVisible({ timeout: 20_000 });
        await expect(receipt).toContainText(otc.name);
        await expect(receipt).toContainText(otc.batchNumber);
        await expect(receipt).not.toContainText(expiredBatch.number);
        await expect(receipt).toContainText(branchName);
        await expect(receipt).toContainText('Counter Gate Cashier');
        await expect(receipt).toContainText(price);
        await expect(receipt).toContainText(cash);
        await expect(receipt).toContainText(change);
        const label = await receipt.getAttribute('aria-label');
        return Number(label?.match(/^Receipt (\d+)/)?.[1]);
      });

    await test.step('Verify the branch stock, cash and audit in PostgreSQL', async () => {
      expect(await journey.read(journeySnapshot)).toEqual({
        fresh: before.fresh - otc.unitsPerPack,
        expired: before.expired,
        second: before.second,
        bills: before.bills + 1,
        tenders: before.tenders + 1,
      });
      const saleId = await journey.read(async (db) => {
        const { rows: sales } = await db.query<{ id: string; status: string; completedAt: Date }>(
          `SELECT id, status, "completedAt" FROM pharmacy_sales
           WHERE "organizationId" = $1 AND "branchId" = $2 AND "receiptNumber" = $3
             AND "createdByUserId" = $4`,
          [organizationId, branchId, receiptNumber, cashierId]
        );
        expect(sales).toMatchObject([{ status: 'COMPLETED', completedAt: expect.any(Date) }]);
        const { id } = sales[0]!;
        const args = [organizationId, id];
        const { rows: lines } = await db.query(
          `SELECT "medicineId", "saleUnit", quantity, "canonicalUnits", "grossMinor", "discountMinor"
           FROM pharmacy_sale_lines WHERE "organizationId" = $1 AND "saleId" = $2`,
          args
        );
        expect(lines).toEqual([
          {
            medicineId: otc.id,
            saleUnit: 'PACK',
            quantity: 1,
            canonicalUnits: otc.unitsPerPack,
            grossMinor: 25_000,
            discountMinor: 0,
          },
        ]);
        const { rows: allocations } = await db.query<{
          units: number;
          delta: number;
          kind: string;
          actorId: string;
          branchId: string;
          movementBranch: string;
          manufacturingBatchId: string;
        }>(
          `SELECT a."canonicalUnits" AS units, m."quantityUnits" AS delta, m.kind, m."actorId",
                  lot."branchId", m."branchId" AS "movementBranch", lot."manufacturingBatchId"
           FROM pharmacy_sale_line_allocations a
           JOIN pharmacy_sale_lines line ON line."organizationId" = a."organizationId" AND line.id = a."saleLineId"
           JOIN pharmacy_inventory_lots lot ON lot."organizationId" = a."organizationId" AND lot.id = a."inventoryLotId"
           LEFT JOIN pharmacy_stock_movements m ON m."organizationId" = a."organizationId"
             AND m.id = a."stockMovementId" AND m."inventoryLotId" = lot.id
           WHERE a."organizationId" = $1 AND line."saleId" = $2`,
          args
        );
        expect(allocations.reduce((sum, row) => sum + row.units, 0)).toBe(otc.unitsPerPack);
        for (const allocation of allocations) {
          expect(allocation).toMatchObject({
            delta: -allocation.units,
            kind: 'SALE',
            actorId: cashierId,
            branchId,
            movementBranch: branchId,
            manufacturingBatchId: otc.batchId,
          });
        }
        const { rows: tenders } = await db.query(
          `SELECT "branchId", "actorId", type, "amountMinor", "cashReceivedMinor", "changeGivenMinor",
                  "drawerSessionId" FROM pharmacy_tenders WHERE "organizationId" = $1 AND "saleId" = $2`,
          args
        );
        expect(tenders).toEqual([
          {
            branchId,
            actorId: cashierId,
            type: 'CASH',
            amountMinor: 25_000,
            cashReceivedMinor: 30_000,
            changeGivenMinor: 5_000,
            drawerSessionId: expect.any(String),
          },
        ]);
        const { rows: drawer } = await db.query(
          `SELECT "actorId", "amountMinor" FROM pharmacy_drawer_movements
           WHERE "organizationId" = $1 AND "drawerSessionId" = $2 AND kind = 'CASH_SALE'`,
          [organizationId, tenders[0]!.drawerSessionId]
        );
        expect(drawer).toEqual([{ actorId: cashierId, amountMinor: 25_000 }]);
        const { rows: completion } = await db.query(
          `SELECT "branchId", "actorId" FROM pharmacy_sale_events
           WHERE "organizationId" = $1 AND "saleId" = $2 AND kind = 'COMPLETED'`,
          args
        );
        expect(completion).toEqual([{ branchId, actorId: cashierId }]);
        return id;
      });
      // The request audit can be written after the response, unlike the sale transaction.
      await expect
        .poll(() =>
          journey.read(async (db) => {
            const { rows } = await db.query(
              `SELECT "actorType", "actorId", source, outcome, metadata FROM audit_logs
           WHERE "organizationId" = $1 AND action = 'pharmacySales.tender' AND input->>'saleId' = $2`,
              [organizationId, saleId]
            );
            return rows;
          })
        )
        .toMatchObject([
          {
            actorType: 'USER',
            actorId: cashierId,
            source: 'TRPC',
            outcome: 'SUCCESS',
            metadata: { branchId },
          },
        ]);
    });
  });
});
