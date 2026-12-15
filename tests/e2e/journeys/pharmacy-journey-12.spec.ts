import { expect, test, type Page } from '@playwright/test';

import { completeWorkspaceSelection } from '../fixtures/restaurant-actor-accessibility';
import { chooseSelectField } from '../fixtures/select-field';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';
import {
  branch,
  gtin,
  medicine,
  pharmacist,
  readStock,
  requireLocalOrigin,
  seedSecondBranch,
  withJourneyDatabase,
} from './pharmacy-journey-12.fixture';

const { organizationId } = PHARMACY_E2E;
const pharmacistId = pharmacist.id;
const blockedReason =
  'Open More, then Pack check to scan a matching pack. Or remove the blocked line before payment.';
const price = '250.00';
const matchingPack = `(01)${gtin}(10)${medicine.batchNumber}(17)280630`;

async function signInPharmacist(page: Page) {
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!password) throw new Error('Seed the local pharmacy E2E users before running Journey 12.');
  await page.goto('/login?callbackUrl=%2Fpharmacy%2Fpharmacist-queue');
  // Wait for hydration via the password visibility control before submitting.
  const field = page.locator('input[name="password"]');
  await expect(async () => {
    if ((await field.getAttribute('type')) === 'password') {
      await page.getByRole('button', { name: 'Show password' }).click();
    }
    await expect(field).toHaveAttribute('type', 'text', { timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  await page.getByLabel('Email').fill(pharmacist.email);
  await field.fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await completeWorkspaceSelection(page, '/login', /Fathom Pharmacy E2E/i);
  await expect(page).toHaveURL(/\/pharmacy\/pharmacist-queue(?:[?#]|$)/, { timeout: 60_000 });
}

async function checkPack(page: Page, lineId: string, payload: string) {
  const packCheck = page.getByRole('button', { name: 'Pack check', exact: true });
  if (!(await packCheck.isVisible())) {
    await page.getByRole('main').getByRole('button', { name: 'More', exact: true }).click();
  }
  await packCheck.click();
  const sheet = page.getByRole('dialog', { name: 'Check a pack against this bill' });
  await expect(sheet).toBeVisible();
  await chooseSelectField(sheet.getByRole('combobox', { name: 'Bill line' }), lineId);
  await sheet.getByLabel('Pack code').fill(payload);
  await sheet.getByRole('button', { name: 'Check pack', exact: true }).click();
  return sheet;
}

// Run with playwright.config.ts and both of its Chromium projects, after the
// standard pharmacy E2E preflight/seed on a disposable loopback database.
test('Journey 12 · a pharmacist must re-check the blocked pack before taking cash', async ({
  page,
  baseURL,
  isMobile,
  browserName,
}) => {
  test.skip(
    process.env.PHARMACY_E2E !== '1',
    'Requires the isolated pharmacy E2E seed and local app.'
  );
  test.setTimeout(180_000);
  requireLocalOrigin(baseURL ?? '');
  expect(browserName).toBe('chromium');
  await page.setViewportSize(isMobile ? { width: 375, height: 812 } : { width: 1440, height: 900 });

  await withJourneyDatabase(async (db) => {
    await seedSecondBranch(db);
    const stock = async () =>
      Object.fromEntries((await readStock(db)).map(({ branchId, units }) => [branchId, units]));
    const before = await stock();
    expect(Object.keys(before).sort()).toEqual([branch.id, PHARMACY_E2E.branchId].sort());
    expect(before[branch.id]).toBeGreaterThanOrEqual(medicine.unitsPerPack);
    expect(before[PHARMACY_E2E.branchId]).toBeGreaterThan(0);
    const started = (await db.query<{ started: Date }>('SELECT now() AS started')).rows[0]!.started;

    await signInPharmacist(page);
    await page.goto('/pharmacy/counter');
    await expect(page.getByRole('heading', { name: 'Counter', level: 1 })).toBeVisible();
    await expect(
      page.getByRole('button', { name: `Open account menu for ${pharmacist.name}` })
    ).toBeVisible();
    const branchPicker = page.getByRole('combobox', { name: 'Branch', exact: true });
    await expect(branchPicker.getByRole('option')).toHaveText(
      [PHARMACY_E2E.branchName, branch.name],
      { timeout: 30_000 }
    );
    await branchPicker.selectOption({ label: branch.name });
    await expect(branchPicker).toHaveValue(branch.id);

    await test.step('Open a drawer and allocate one boxed pack at Riverside', async () => {
      const opening = page.getByLabel('Opening cash', { exact: true });
      await opening.fill('0');
      await expect(opening).toHaveValue('0');
      await page.getByRole('button', { name: 'Open cash drawer', exact: true }).click();
      await expect(
        page.getByText('Cash drawer opened for this counter.', { exact: true })
      ).toBeVisible();
      const search = page.getByLabel('Scan or search');
      await search.fill(medicine.barcode);
      await search.press('Enter');
    });

    const line = page
      .getByRole('table', { name: 'Cart lines' })
      .getByRole('row')
      .filter({
        has: page.getByRole('rowheader', { name: new RegExp(`^${medicine.name}`) }),
      });
    const paymentArea = isMobile
      ? page.locator('[aria-label="Phone payment"]')
      : page.getByRole('complementary', { name: 'Bill total' });
    const pay = paymentArea.getByRole('button', { name: /^Take payment/ });
    const tender = page.getByRole('dialog', { name: /^Take payment/ });
    await expect(line).toBeVisible();
    await expect(line).toContainText(price);
    await expect(pay).toBeEnabled();

    const billLines = await db.query<{
      saleId: string;
      lineId: string;
      quantity: number;
      canonicalUnits: number;
    }>(
      `SELECT s.id AS "saleId", l.id AS "lineId", l.quantity, l."canonicalUnits"
       FROM pharmacy_sales s JOIN pharmacy_sale_lines l
         ON (l."organizationId", l."branchId", l."saleId") = (s."organizationId", s."branchId", s.id)
       WHERE s."organizationId" = $1 AND s."branchId" = $2 AND s."createdByUserId" = $3
         AND s."createdAt" >= $4 AND l."medicineId" = $5`,
      [organizationId, branch.id, pharmacistId, started, medicine.id]
    );
    expect(billLines.rows).toEqual([
      {
        saleId: expect.any(String),
        lineId: expect.any(String),
        quantity: 1,
        canonicalUnits: medicine.unitsPerPack,
      },
    ]);
    const { saleId, lineId } = billLines.rows[0]!;
    const readBill = async () =>
      (
        await db.query(
          `SELECT s.status, s."receiptNumber", l.quantity, l."packCheckBlocked"
         FROM pharmacy_sales s JOIN pharmacy_sale_lines l
           ON (l."organizationId", l."branchId", l."saleId") = (s."organizationId", s."branchId", s.id)
         WHERE s."organizationId" = $1 AND s."branchId" = $2 AND s.id = $3 AND l.id = $4`,
          [organizationId, branch.id, saleId, lineId]
        )
      ).rows;
    const readTenders = async () =>
      (
        await db.query(
          `SELECT t.type, t."amountMinor", t."cashReceivedMinor", t."changeGivenMinor", t."actorId",
                t."drawerSessionId"
         FROM pharmacy_tenders t
         WHERE t."organizationId" = $1 AND t."branchId" = $2 AND t."saleId" = $3`,
          [organizationId, branch.id, saleId]
        )
      ).rows;
    const allocated = { ...before, [branch.id]: before[branch.id]! - medicine.unitsPerPack };
    expect(await stock()).toEqual(allocated);

    await test.step('Wrong batch refuses payment and refuses replacing the blocked quantity', async () => {
      const sheet = await checkPack(page, lineId, `(01)${gtin}(10)J12-WRONG-BATCH(17)280630`);
      await expect(sheet.getByRole('alert')).toContainText(
        'This pack doesn’t match the bill line.'
      );
      await page.keyboard.press('Escape');
      await expect(sheet).toBeHidden();
      await expect(pay).toBeDisabled();
      await expect(pay).toHaveAccessibleDescription(blockedReason);
      // F9 can open the sheet for review, but it must not make the cash action available.
      await page.keyboard.press('F9');
      await expect(tender).toBeVisible();
      await expect(tender.getByRole('alert').filter({ hasText: 'Payment locked' })).toBeVisible();
      await expect(
        tender.getByRole('button', { name: 'Take payment', exact: true })
      ).toBeDisabled();
      await tender.getByRole('button', { name: 'Close', exact: true }).click();
      await expect(tender).toBeHidden();

      await page.reload();
      // An unenrolled browser returns to its first branch. Re-select Riverside
      // and let the counter restore that branch's active bill from its own state.
      await branchPicker.selectOption({ label: branch.name });
      await expect(branchPicker).toHaveValue(branch.id);
      await expect(line).toBeVisible();
      await expect(pay).toBeDisabled();
      await expect(pay).toHaveAccessibleDescription(blockedReason);
      await line.getByRole('button', { name: /^\+ Fathomol/ }).click();
      await expect(
        page.getByText('Scan a matching pack for the blocked bill line, or remove the line.', {
          exact: true,
        })
      ).toBeVisible();
      await expect(line.getByRole('textbox', { name: /^Quantity:/ })).toHaveValue('1');

      expect(await readBill()).toEqual([
        { status: 'OPEN', receiptNumber: null, quantity: 1, packCheckBlocked: true },
      ]);
      expect(await readTenders()).toEqual([]);
      expect(await stock()).toEqual(allocated);
    });

    const receiptNumber =
      await test.step('Matching batch unlocks the line and exact cash shows the receipt preview', async () => {
        const sheet = await checkPack(page, lineId, matchingPack);
        await expect(sheet.getByRole('status')).toHaveText(
          'The pack matches this line’s allocated batch. Check recorded.'
        );
        await expect(sheet.getByRole('alert')).toHaveCount(0);
        await page.keyboard.press('Escape');
        await expect(sheet).toBeHidden();
        await expect(pay).toBeEnabled();
        expect(await readBill()).toEqual([
          { status: 'OPEN', receiptNumber: null, quantity: 1, packCheckBlocked: false },
        ]);
        await pay.click();
        await expect(tender).toBeVisible();
        await expect(tender.getByLabel('Cash received')).toHaveValue(price);
        await tender.getByRole('button', { name: 'Take payment', exact: true }).click();

        const preview = page.getByRole('dialog', { name: 'Receipt preview' });
        const receipt = preview.getByRole('region', {
          name: /^Receipt \d+ · Counter [A-Z0-9]{4}$/,
        });
        await expect(preview.getByRole('heading', { name: 'Payment recorded' })).toBeVisible({
          timeout: 30_000,
        });
        await expect(preview.getByText(`PKR ${price}`, { exact: true })).toBeVisible();
        await expect(receipt.getByText(`Branch: ${branch.name}`, { exact: true })).toBeVisible();
        await expect(receipt.getByText(new RegExp(`Batch: ${medicine.batchNumber}`))).toBeVisible();
        const label = await receipt.getAttribute('aria-label');
        return Number(label?.match(/^Receipt (\d+)/)?.[1]);
      });

    await test.step('Reconcile the receipt, the two branches and the audit trail', async () => {
      expect(receiptNumber).toBeGreaterThan(0);
      expect(await readBill()).toEqual([
        { status: 'COMPLETED', receiptNumber, quantity: 1, packCheckBlocked: false },
      ]);
      expect(await stock()).toEqual(allocated);
      const movement = await db.query(
        `SELECT a."canonicalUnits", m.kind, m."quantityUnits", m."sealedPackDelta", m."inventoryLotId",
                m."stockLocationId", m."actorId"
         FROM pharmacy_sale_line_allocations a JOIN pharmacy_stock_movements m
           ON (m."organizationId", m."branchId", m.id) = (a."organizationId", a."branchId", a."stockMovementId")
         WHERE a."organizationId" = $1 AND a."branchId" = $2 AND a."saleLineId" = $3`,
        [organizationId, branch.id, lineId]
      );
      expect(movement.rows).toEqual([
        {
          canonicalUnits: medicine.unitsPerPack,
          kind: 'SALE',
          quantityUnits: -medicine.unitsPerPack,
          sealedPackDelta: -1,
          inventoryLotId: branch.lot,
          stockLocationId: branch.location,
          actorId: pharmacistId,
        },
      ]);
      const tenders = await readTenders();
      expect(tenders).toEqual([
        {
          type: 'CASH',
          amountMinor: medicine.printedMrpMinor,
          cashReceivedMinor: medicine.printedMrpMinor,
          changeGivenMinor: 0,
          actorId: pharmacistId,
          drawerSessionId: expect.any(String),
        },
      ]);
      const cash = await db.query(
        `SELECT "amountMinor", "actorId" FROM pharmacy_drawer_movements
         WHERE "organizationId" = $1 AND "drawerSessionId" = $2 AND kind = 'CASH_SALE'`,
        [organizationId, tenders[0]?.drawerSessionId]
      );
      expect(cash.rows).toEqual([{ amountMinor: medicine.printedMrpMinor, actorId: pharmacistId }]);
      const checks = await db.query(
        `SELECT e."actorId", e.payload->>'saleLineId' AS "saleLineId",
                e.payload->'matched' AS matched, scan.status, scan."batchNumber"
         FROM pharmacy_sale_events e JOIN pharmacy_pack_authentication_scans scan
           ON (scan."organizationId", scan."branchId", scan.id) =
              (e."organizationId", e."branchId", e.payload->>'scanId')
         WHERE e."organizationId" = $1 AND e."branchId" = $2 AND e."saleId" = $3
           AND e.kind = 'PACK_CHECK'
         ORDER BY e."occurredAt"`,
        [organizationId, branch.id, saleId]
      );
      expect(checks.rows).toEqual([
        {
          actorId: pharmacistId,
          saleLineId: lineId,
          matched: false,
          status: 'FLAGGED',
          batchNumber: 'J12-WRONG-BATCH',
        },
        {
          actorId: pharmacistId,
          saleLineId: lineId,
          matched: true,
          status: 'VERIFIED',
          batchNumber: medicine.batchNumber,
        },
      ]);
      await expect
        .poll(
          async () =>
            (
              await db.query(
                `SELECT "actorId", "targetType", outcome, input, metadata->>'branchId' AS "branchId"
         FROM audit_logs WHERE "organizationId" = $1 AND "targetId" = $2
           AND action = 'pharmacySales.checkBillLinePack'`,
                [organizationId, lineId]
              )
            ).rows
        )
        .toEqual(
          Array.from({ length: 2 }, () => ({
            actorId: pharmacistId,
            targetType: 'PharmacySaleLine',
            outcome: 'SUCCESS',
            input: '[skipped]',
            branchId: branch.id,
          }))
        );
    });
  });
});
