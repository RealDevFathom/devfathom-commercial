import { expect, test, type Page } from '@playwright/test';
import type { Client } from 'pg';

import { completeWorkspaceSelection } from '../fixtures/restaurant-actor-accessibility';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';
import {
  assertLocalJourneyUrl,
  readStock,
  secondBranchId,
  withJourneyDatabase,
} from './pharmacy-journey-6.fixture';

const { organizationId, branchId, cashierId, cashierEmail, adminId, adminPinCredentialId } =
  PHARMACY_E2E;
const otc = PHARMACY_E2E.medicines.otc;
const refusal = /That PIN did not approve the discount, so the item was not added/;

// With the existing pharmacy counter seed and a local app: PHARMACY_E2E=1
// bunx playwright test tests/e2e/journeys/pharmacy-journey-6.spec.ts --workers=1
// The standard config runs both Chromium projects. Don't register this fixture in
// general browser runs that haven't opted into the disposable pharmacy lane.
const pharmacyJourney = process.env.PHARMACY_E2E === '1' ? test : undefined;
pharmacyJourney?.(
  'journey 6: a cashier needs a supervisor to discount an item',
  async ({ page, baseURL }, testInfo) => {
    test.setTimeout(90_000);
    expect(testInfo.project.use.browserName ?? 'chromium').toBe('chromium');
    const origin = assertLocalJourneyUrl(baseURL, 'PLAYWRIGHT_BASE_URL');
    const mobile = testInfo.project.use.isMobile;
    await page.setViewportSize(mobile ? { width: 375, height: 812 } : { width: 1440, height: 900 });

    await withJourneyDatabase(async (db) => {
      const baseline = await readStock(db);
      expect(baseline).toEqual([
        { branchId, onHandUnits: expect.any(Number) },
        { branchId: secondBranchId, onHandUnits: otc.unitsPerPack },
      ]);
      expect(baseline[0]!.onHandUnits).toBeGreaterThan(0);
      const {
        rows: [{ startedAt }],
      } = await db.query<{ startedAt: string }>('SELECT clock_timestamp()::text AS "startedAt"');

      const scan = page.getByLabel('Scan or search');
      const cart = page.getByRole('table', { name: 'Cart lines' });
      const line = cart
        .getByRole('row')
        .filter({ has: page.getByRole('rowheader', { name: new RegExp(otc.name) }) });
      const totals = page.getByRole('complementary', { name: 'Bill total' });
      const takePayment = (
        mobile ? page.locator('[aria-label="Phone payment"]') : totals
      ).getByRole('button', { name: /^Take payment/ });
      const approval = page.getByRole('dialog', { name: 'Approve this discount?' });
      const receipt = page.getByRole('region', { name: /^Receipt \d+ · Counter [A-Z0-9]{4}$/ });
      const strikes = () => readStrikes(db);

      await test.step('Sign in as the cashier and request a 10% discount on the next item', async () => {
        await signInCashier(page, origin);
        await expect(page.getByRole('heading', { name: 'Counter', level: 1 })).toBeVisible();
        const openingCash = page.getByLabel('Opening cash', { exact: true });
        await expect(openingCash).toBeEnabled({ timeout: 30_000 });
        if ((await openingCash.getAttribute('readonly')) === null) await openingCash.fill('0');
        await expect(openingCash).toHaveValue('0');
        await page.getByRole('button', { name: 'Open cash drawer', exact: true }).click();
        await expect(scan).toBeFocused();

        await holdDiscount();
      });

      const before = await strikes();
      expect(before).toEqual({ failedAttempts: 0, lockedUntil: null });

      async function holdDiscount() {
        await totals.getByRole('button', { name: 'Discount', exact: true }).click();
        const sheet = page.getByRole('dialog', { name: 'Discount on the next item' });
        await expect(sheet.getByRole('region', { name: 'Supervisor approval' })).toContainText(
          'A manager or owner must approve a discount you cannot give on your own.'
        );
        await sheet.getByLabel('Discount (%)').fill('10');
        await sheet.getByRole('button', { name: 'Apply to next item' }).click();
        await expect(sheet).toBeHidden();
        await expect(
          page.getByRole('status').filter({ hasText: '10% off the next item' })
        ).toBeVisible();
      }

      async function requestApproval() {
        await scan.clear();
        await scan.fill(otc.brandName);
        const result = page.getByRole('list', { name: 'Search results' }).getByRole('button', {
          name: new RegExp(otc.name),
          pressed: true,
        });
        await expect(result).toBeVisible({ timeout: 15_000 });
        await result.click();
        await expect(approval).toBeVisible();
        await expect(approval).toContainText('a discount of Rs 0.25');
        await approval.getByRole('combobox', { name: 'Approving manager or owner' }).selectOption({
          label: 'Pharmacy Administrator',
        });
      }

      async function submitPin(value: string) {
        const pin = approval.getByLabel('Approver PIN', { exact: true });
        await expect(pin).toBeEmpty();
        await pin.fill(value);
        await approval.getByRole('button', { name: 'Approve discount', exact: true }).click();
      }

      async function readSales() {
        return (
          await db.query<{
            id: string;
            branchId: string;
            status: string;
            receiptNumber: number | null;
          }>(
            `SELECT id,"branchId",status,"receiptNumber" FROM pharmacy_sales
         WHERE "organizationId"=$1 AND "createdByUserId"=$2 AND "createdAt">=$3::timestamptz`,
            [organizationId, cashierId, startedAt]
          )
        ).rows;
      }

      let saleId: string;
      await test.step('Refuse the unapproved discount and count two wrong PINs without selling', async () => {
        await requestApproval();
        await expect(
          approval.getByRole('button', { name: 'Approve discount', exact: true })
        ).toBeDisabled();
        const opened = await readSales();
        expect(opened).toEqual([
          { id: expect.any(String), branchId, status: 'OPEN', receiptNumber: null },
        ]);
        saleId = opened[0]!.id;
        expect(await strikes()).toEqual(before);

        for (const [index, wrongPin] of ['0000', '0001'].entries()) {
          if (index > 0) {
            await holdDiscount();
            await requestApproval();
          }
          await submitPin(wrongPin);
          await expect(approval).toBeHidden();
          await expect(page.getByText(refusal)).toBeVisible();
          await expect(line).toHaveCount(0);
          await expect(takePayment).toBeDisabled();
          expect(await strikes()).toEqual({
            failedAttempts: before.failedAttempts + index + 1,
            lockedUntil: null,
          });
          expect(await readStock(db)).toEqual(baseline);
          expect(await saleLines(db, saleId)).toEqual([]);
          expect(await saleTenders(db, saleId)).toEqual([]);
        }
        expect(await readSales()).toEqual(opened);
      });

      await test.step('Accept the configured supervisor PIN and take exactly Rs 2.25 cash', async () => {
        // A refused next-item discount is cleared, so the cashier requests it again.
        await holdDiscount();
        await requestApproval();
        await submitPin(PHARMACY_E2E.adminPin);
        await expect(approval).toBeHidden();
        await expect(line).toContainText('2.25');
        for (const [label, amount] of [
          ['Gross', '2.50'],
          ['Discount', '0.25'],
          ['Total', '2.25'],
        ]) {
          await expect(
            totals
              .locator('dt')
              .filter({ hasText: new RegExp(`^${label}$`) })
              .locator('..')
              .locator('dd')
          ).toHaveText(amount);
        }

        await takePayment.click();
        const payment = page.getByRole('dialog', { name: /^Take payment/ });
        await expect(payment.getByLabel('Cash received')).toHaveValue('2.25');
        await expect(payment.getByText('Change', { exact: true }).locator('..')).toContainText(
          '0.00'
        );
        await payment.getByRole('button', { name: 'Take payment', exact: true }).click();
        await expect(receipt).toBeVisible();
        await expect(receipt).toContainText(PHARMACY_E2E.branchName);
        await expect(receipt).toContainText(otc.name);
        await expect(receipt).toContainText('2.25');
        await expect(receipt).toContainText(/Cash/i);
      });

      await test.step('Verify one sale, one cash posting, the branch stock and the approval audit', async () => {
        const sales = await readSales();
        expect(sales).toEqual([
          { id: saleId, branchId, status: 'COMPLETED', receiptNumber: expect.any(Number) },
        ]);
        await expect(receipt).toHaveAccessibleName(
          new RegExp(`^Receipt ${sales[0]!.receiptNumber} · Counter [A-Z0-9]{4}$`)
        );
        expect(await saleLines(db, saleId)).toEqual([
          {
            medicineId: otc.id,
            canonicalUnits: 1,
            grossMinor: 250,
            discountMinor: 25,
            approvedByUserId: adminId,
            approvalPolicy: 'MANAGER_PIN',
          },
        ]);
        expect(await readStock(db)).toEqual([
          { ...baseline[0]!, onHandUnits: baseline[0]!.onHandUnits - 1 },
          baseline[1],
        ]);
        expect(await saleTenders(db, saleId)).toEqual([
          {
            branchId,
            actorId: cashierId,
            type: 'CASH',
            amountMinor: 225,
            cashReceivedMinor: 225,
            changeGivenMinor: 0,
            drawerSessionId: expect.any(String),
          },
        ]);
        const { rows: movements } = await db.query(
          `SELECT m.kind,m."amountMinor",m."actorId"
         FROM pharmacy_drawer_movements m JOIN pharmacy_tenders t
           ON t."organizationId"=m."organizationId" AND t."drawerSessionId"=m."drawerSessionId"
         WHERE t."organizationId"=$1 AND t."saleId"=$2 AND m.kind='CASH_SALE'`,
          [organizationId, saleId]
        );
        expect(movements).toEqual([{ kind: 'CASH_SALE', amountMinor: 225, actorId: cashierId }]);
        expect(await strikes()).toEqual(before);

        const { rows: audit } = await db.query(
          `SELECT "actorId",outcome,"errorCode","targetType",input,metadata
         FROM audit_logs
         WHERE "organizationId"=$1 AND "targetId"=$2 AND action='pharmacySales.addLine'
         ORDER BY "createdAt",id`,
          [organizationId, saleId]
        );
        const common = { actorId: cashierId, targetType: 'PharmacySale', input: '[skipped]' };
        // Each request first lacks a credential. The first two PIN submissions are also refused.
        expect(audit.slice(0, -1)).toEqual(
          Array.from({ length: 5 }, () => ({
            ...common,
            outcome: 'FAILURE',
            errorCode: 'FORBIDDEN',
            metadata: { branchId },
          }))
        );
        expect(audit.at(-1)).toEqual({
          ...common,
          outcome: 'SUCCESS',
          errorCode: null,
          metadata: {
            branchId,
            discountApproval: {
              approvedByUserId: adminId,
              approvalBranchId: branchId,
              approvalPolicy: 'MANAGER_PIN',
              credentialId: '[REDACTED]',
              selfApproved: false,
            },
          },
        });
      });
    });
  }
);

async function signInCashier(page: Page, origin: URL) {
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!password) throw new Error('PHARMACY_E2E_ADMIN_PASSWORD is required for the seeded cashier.');
  await page.goto(new URL('/login?callbackUrl=%2Fpharmacy%2Fcounter', origin).href);
  // Revealing the field proves the client form is hydrated before submission.
  const passwordInput = page.locator('input[name="password"]');
  await expect(async () => {
    if ((await passwordInput.getAttribute('type')) === 'password') {
      await page.getByRole('button', { name: 'Show password' }).click();
    }
    await expect(passwordInput).toHaveAttribute('type', 'text', { timeout: 500 });
  }).toPass({ timeout: 15_000 });
  await page.getByLabel('Email').fill(cashierEmail);
  await passwordInput.fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await completeWorkspaceSelection(page, '/login', /^Fathom Pharmacy E2E/i);
  await expect(page).toHaveURL(/\/pharmacy\/counter(?:\?|$)/);
  expect(new URL(page.url()).origin).toBe(origin.origin);
}

async function readStrikes(db: Client) {
  const { rows } = await db.query<{ failedAttempts: number; lockedUntil: Date | null }>(
    'SELECT "failedAttempts","lockedUntil" FROM restaurant_operator_credentials WHERE "organizationId"=$1 AND id=$2',
    [organizationId, adminPinCredentialId]
  );
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

async function saleLines(db: Client, saleId: string) {
  return (
    await db.query(
      `SELECT "medicineId","canonicalUnits","grossMinor","discountMinor","approvedByUserId","approvalPolicy"
     FROM pharmacy_sale_lines WHERE "organizationId"=$1 AND "saleId"=$2`,
      [organizationId, saleId]
    )
  ).rows;
}

async function saleTenders(db: Client, saleId: string) {
  return (
    await db.query(
      `SELECT "branchId","actorId",type,"amountMinor","cashReceivedMinor","changeGivenMinor","drawerSessionId"
     FROM pharmacy_tenders WHERE "organizationId"=$1 AND "saleId"=$2`,
      [organizationId, saleId]
    )
  ).rows;
}
