import { expect, test, type Page } from '@playwright/test';

import { chooseSelectField } from '../fixtures/select-field';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';
import {
  address,
  auditRows,
  branchTenders,
  otherBranch,
  registerEntries,
  registerSerial,
  seedJourney,
  stock,
  tenders,
  withJourneyDb,
  witnessName,
} from './pharmacy-journey-10.fixture';

// Run after scripts/seed-pharmacy-e2e.ts against its disposable DB and a local app.
// Both projects draw from the same lot, so run them in one worker:
// PHARMACY_E2E=1 PLAYWRIGHT_BASE_URL=http://127.0.0.1:4331 \
//   bunx playwright test pharmacy-journey-10.spec.ts --workers=1
test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable Journey 10 seed.');
test.setTimeout(150_000);

const { branchId, branchName, patientName, patientId, pharmacistId, pharmacistEmail, adminId } =
  PHARMACY_E2E;
const medicine = PHARMACY_E2E.medicines.controlled;
const authoriseName = /^Authorise Fathomadol/;
const minorPerCapsule = 1_500;

async function signInAtCounter(page: Page) {
  await page.goto('/login?callbackUrl=/pharmacy/counter');
  const password = page.locator('input[name="password"]');
  // The visibility control responds only after the login form has hydrated.
  await expect(async () => {
    if ((await password.getAttribute('type')) === 'password') {
      await page.getByRole('button', { name: 'Show password' }).click();
    }
    await expect(password).toHaveAttribute('type', 'text');
  }).toPass({ timeout: 15_000 });
  await page.getByLabel('Email').fill(pharmacistEmail);
  await password.fill(process.env.PHARMACY_E2E_ADMIN_PASSWORD!);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(/\/pharmacy\/counter$/, { timeout: 60_000 });
  await expect(page.getByRole('heading', { name: 'Counter', exact: true })).toBeVisible({
    timeout: 45_000,
  });
  const branch = page.getByRole('combobox', { name: 'Branch', exact: true });
  await expect(branch).toHaveValue(branchId, { timeout: 30_000 });
  await expect(branch.locator('option:checked')).toHaveText(branchName);
  await expect(branch.locator('option')).toHaveText([branchName, otherBranch.name]);
  const openingCash = page.getByLabel('Opening cash', { exact: true });
  await openingCash.fill('0', { timeout: 20_000 });
  await page.getByRole('button', { name: 'Open cash drawer', exact: true }).click();
  await expect(
    page.getByRole('status').filter({ hasText: 'Cash drawer opened for this counter' })
  ).toBeVisible();
  await expect(page.getByLabel('Scan or search')).toBeEnabled();
}

async function stageControlledLine(page: Page, quantity: number) {
  await page.getByLabel('Scan or search').fill(medicine.name);
  const results = page.getByRole('list', { name: 'Search results' });
  const result = results.getByRole('button', { name: new RegExp(medicine.name) }).filter({
    hasText: medicine.name,
  });
  await expect(result).toContainText('Controlled', { timeout: 15_000 });
  await results
    .getByRole('button', {
      name: 'Quantity or batch first: ' + medicine.name,
      exact: true,
    })
    .click();
  const nextLine = page.getByRole('region', { name: 'Next line' });
  await nextLine
    .getByRole('radiogroup', { name: 'Sale unit' })
    .getByRole('radio', { name: /Capsule/i })
    .click();
  await nextLine.getByLabel('Quantity', { exact: true }).fill(String(quantity));
  await nextLine.getByRole('button', { name: /^Add to cart/ }).click();
  const sheet = page.getByRole('dialog', { name: authoriseName });
  await expect(sheet).toBeVisible();
  await expect(sheet).toContainText('Controlled medicine · online only');
  return sheet;
}

async function payCash(page: Page, quantity: number, mobile: boolean) {
  const total = ((quantity * minorPerCapsule) / 100).toFixed(2);
  const cart = page.getByRole('table', { name: 'Cart lines' });
  const line = cart.getByRole('row').filter({ hasText: medicine.name });
  await expect(line).toContainText('Controlled');
  await expect(line).toContainText(medicine.batchNumber);
  await expect(line).toContainText(total);
  const paymentEntry = page.getByLabel(mobile ? 'Phone payment' : 'Bill total', { exact: true });
  await paymentEntry.getByRole('button', { name: /^Take payment/ }).click();
  const payment = page.getByRole('dialog', { name: `Take payment · ${total}` });
  await expect(payment.getByLabel('Cash received')).toHaveValue(total);
  await expect(payment.getByText('Change', { exact: true }).locator('..')).toContainText('0.00');
  await payment.getByRole('button', { name: 'Take payment', exact: true }).click();

  const dialog = page.getByRole('dialog', { name: 'Receipt preview' });
  const receipt = dialog.getByRole('region', { name: /^Receipt \d+ · Counter [A-Z0-9]{4}$/ });
  await expect(receipt).toBeVisible({ timeout: 15_000 });
  await expect(receipt).toContainText(medicine.name);
  await expect(receipt).toContainText(medicine.batchNumber);
  await expect(receipt).toContainText(total);
  const number = Number((await receipt.getAttribute('aria-label'))!.match(/^Receipt (\d+)/)![1]);
  await dialog.getByRole('button', { name: /^Close/ }).click();
  if (mobile) await paymentEntry.getByRole('button', { name: 'Bill', exact: true }).click();
  const billTotal = page.getByLabel('Bill total', { exact: true });
  await expect(billTotal.getByText(`Paid · receipt ${number}`, { exact: true })).toBeVisible();
  return number;
}

type RegisterSale = { serial: number; quantity: number; balance: number };
async function expectRegister(page: Page, mobile: boolean, entries: RegisterSale[]) {
  await page.goto('/pharmacy/controlled-register');
  await expect(page.getByRole('heading', { name: 'Controlled register', level: 1 })).toBeVisible();
  const branch = page.getByRole('combobox', { name: 'Branch', exact: true });
  await expect(branch).toContainText(branchName);
  for (const { serial, quantity, balance } of entries) {
    if (mobile) {
      const card = page.getByRole('article').filter({ hasText: new RegExp(`^${serial} ·`) });
      await expect(card).toBeVisible();
      await expect(card).toContainText(
        `${medicine.name} · ${medicine.batchNumber} · qty ${quantity}`
      );
      await expect(card).toContainText(`${patientName} · ${witnessName} · balance ${balance}`);
    } else {
      const register = page.getByRole('region', { name: 'Controlled medicine register' });
      const row = register.getByRole('row').filter({
        has: page.getByRole('cell', { name: String(serial), exact: true }),
      });
      await expect(row).toBeVisible();
      await expect(
        row.getByText(
          serial === entries[0]!.serial ? 'Sale' : `Sale · repeats ${entries[0]!.serial}`,
          { exact: true }
        )
      ).toBeVisible();
      await expect(row.getByRole('cell', { name: patientName, exact: false })).toContainText(
        address
      );
      await expect(row.getByRole('cell', { name: medicine.name, exact: false })).toBeVisible();
      await expect(
        row.getByRole('cell', { name: new RegExp(`^${quantity}\\s+-${quantity}$`) })
      ).toBeVisible();
      await expect(
        row.getByRole('cell', { name: medicine.batchNumber, exact: true })
      ).toBeVisible();
      await expect(row.getByRole('cell', { name: witnessName, exact: false })).toBeVisible();
      await expect(row.getByRole('cell').last()).toHaveText(String(balance));
    }
  }
  if (entries.length === 2) {
    await chooseSelectField(branch, { label: otherBranch.name });
    await expect(
      page.getByText('No rows yet. A sale or purchase of a controlled medicine adds the first one.')
    ).toBeVisible();
    await expect(page.getByText(medicine.batchNumber, { exact: false })).toHaveCount(0);
  }
}

test('pharmacist posts two controlled cash sales to one branch register', async ({
  page,
  context,
  baseURL,
  browserName,
  isMobile,
}) => {
  expect(browserName).toBe('chromium');
  expect(baseURL, 'only the sandbox app may be used').toMatch(
    /^http:\/\/(?:127\.0\.0\.1|localhost):\d+\/?$/
  );
  const viewport = isMobile ? { width: 375, height: 812 } : { width: 1440, height: 900 };
  await page.setViewportSize(viewport);
  await context.route('**/*', (route) =>
    new URL(route.request().url()).origin === new URL(baseURL!).origin
      ? route.continue()
      : route.abort()
  );

  await withJourneyDb(async (db) => {
    const { rxId, lineId } = await seedJourney(db);
    const startingStock = await stock(db);
    expect(startingStock).toHaveLength(1);
    const initial = startingStock[0]!;
    expect(initial.loose).toBeGreaterThanOrEqual(3);
    const firstSerial = (await registerSerial(db)) + 1;
    const openingTenders = await branchTenders(db);
    const annexStock = await stock(db, otherBranch.id);
    const annexTenders = await branchTenders(db, otherBranch.id);
    expect(annexTenders).toEqual({ count: 0, totalMinor: 0 });
    expect(annexStock).toEqual([]);
    expect(await registerSerial(db, otherBranch.id)).toBe(0);
    await signInAtCounter(page);
    const registerPage = await context.newPage();
    await registerPage.setViewportSize(viewport);
    const entries: RegisterSale[] = [];
    const saleIds: string[] = [];
    const receiptNumbers: number[] = [];

    for (const quantity of [1, 2]) {
      await test.step(quantity === 1 ? 'First supply' : 'Repeat supply', async () => {
        const sheet = await stageControlledLine(page, quantity);
        const authorise = sheet.getByRole('button', { name: 'Authorise line' });

        if (quantity === 1) {
          await test.step('Refuse to add without a patient or dispensing authority', async () => {
            await expect(sheet).toContainText(/Still needed: the patient/);
            await expect(authorise).toBeDisabled();
            expect(await registerSerial(db)).toBe(firstSerial - 1);
            expect(await stock(db)).toEqual(startingStock);
            expect(await branchTenders(db)).toEqual(openingTenders);
          });
        }
        await sheet.getByRole('button', { name: 'Find the patient' }).click();
        const checks = page.getByRole('dialog', { name: 'Patient, prescription and checks' });
        const find = checks.getByLabel('Find patient');
        await find.fill(patientName);
        await find.press('Enter');
        await checks.getByRole('button', { name: new RegExp(patientName) }).click();
        await checks.getByRole('button', { name: authoriseName }).click();
        await expect(sheet.getByText(patientName, { exact: true })).toBeVisible();
        await sheet.getByLabel('Patient address').fill(address);
        await sheet.getByLabel('Prescription line').selectOption(lineId);
        await sheet.getByLabel('I wrote the register number on the prescription').check();
        await sheet
          .getByRole('combobox', { name: 'Approving pharmacist', exact: true })
          .selectOption({ label: witnessName });
        const pin = sheet.getByLabel('Pharmacist PIN', { exact: true });

        if (quantity === 1) {
          await test.step('Refuse an incorrect independent pharmacist PIN', async () => {
            await pin.fill('0000');
            await authorise.click();
            await expect(sheet.getByRole('alert')).toContainText(
              'Controlled medicine requires the patient address, an independent pharmacist PIN'
            );
            await expect(pin).toHaveValue('');
            expect(await registerEntries(db, lineId)).toEqual([]);
            expect(await registerSerial(db)).toBe(firstSerial - 1);
            expect(await stock(db)).toEqual(startingStock);
            expect(await branchTenders(db)).toEqual(openingTenders);
          });
        } else {
          const earlierSerial = sheet.getByLabel('Earlier register serial');
          await test.step('Refuse a repeat tied to a nonexistent branch register serial', async () => {
            await earlierSerial.fill(String(firstSerial + 1));
            await pin.fill(PHARMACY_E2E.adminPin);
            await authorise.click();
            await expect(sheet.getByRole('alert')).toHaveText(
              'That earlier register serial is not on this branch.'
            );
            await expect(pin).toHaveValue('');
            expect(await registerEntries(db, lineId)).toHaveLength(1);
            expect(await registerSerial(db)).toBe(firstSerial);
            expect(await stock(db)).toEqual([
              { ...initial, onHand: initial.onHand - 1, loose: initial.loose - 1 },
            ]);
            expect(await branchTenders(db)).toEqual({
              count: openingTenders.count + 1,
              totalMinor: openingTenders.totalMinor + minorPerCapsule,
            });
          });
          await earlierSerial.fill(String(firstSerial));
        }

        await pin.fill(PHARMACY_E2E.adminPin);
        await authorise.click();
        await expect(sheet).toBeHidden({ timeout: 15_000 });
        await expect(
          page.getByText(`${quantity} × ${medicine.name} added.`, { exact: true })
        ).toBeVisible();
        const receipt = await payCash(page, quantity, isMobile);
        expect(receiptNumbers).not.toContain(receipt);
        receiptNumbers.push(receipt);
        const unitsSold = quantity === 1 ? 1 : 3;
        const balance = initial.onHand - unitsSold;
        const serial = firstSerial + entries.length;
        entries.push({ serial, quantity, balance });
        const rows = await registerEntries(db, lineId);
        expect(rows).toHaveLength(entries.length);
        expect(rows).toMatchObject(
          entries.map((entry, index) => ({
            branchId,
            serial: entry.serial,
            entryKind: 'SALE',
            quantityCanonicalUnits: entry.quantity,
            balanceDelta: -entry.quantity,
            runningBalance: entry.balance,
            inventoryLotId: initial.lotId,
            batchNumber: medicine.batchNumber,
            patientId,
            patientAddress: address,
            prescriptionId: rxId,
            prescriptionLineId: lineId,
            recordedByUserId: pharmacistId,
            witnessedByUserId: adminId,
            rxSerialWritten: true,
            emergency: false,
            earlierSerial: index === 0 ? null : firstSerial,
            saleId: expect.any(String),
            movementKind: 'SALE',
            movementQuantity: -entry.quantity,
          }))
        );
        const saleId = rows.at(-1)!.saleId;
        expect(saleIds).not.toContain(saleId);
        saleIds.push(saleId);
        expect(await stock(db)).toEqual([
          { ...initial, onHand: balance, loose: initial.loose - unitsSold },
        ]);
        expect(await tenders(db, saleId)).toEqual([
          {
            branchId,
            createdByUserId: pharmacistId,
            status: 'COMPLETED',
            receiptNumber: receipt,
            type: 'CASH',
            actorId: pharmacistId,
            amountMinor: quantity * minorPerCapsule,
            cashReceivedMinor: quantity * minorPerCapsule,
            changeGivenMinor: 0,
          },
        ]);
        expect(await branchTenders(db)).toEqual({
          count: openingTenders.count + entries.length,
          totalMinor: openingTenders.totalMinor + unitsSold * minorPerCapsule,
        });
        const audit = await auditRows(db, saleId);
        expect(audit).toHaveLength(2);
        expect(audit).toMatchObject(
          audit.map(() => ({
            branchId,
            actorId: pharmacistId,
            source: 'TRPC',
            targetType: 'PharmacySale',
            input: '[skipped]',
          }))
        );
        expect(audit.at(-1)).toMatchObject({ outcome: 'SUCCESS' });
        await expectRegister(registerPage, isMobile, entries);

        if (quantity === 1) {
          await page
            .getByLabel('Bill total', { exact: true })
            .getByRole('button', { name: 'Start next bill', exact: true })
            .click();
        }
      });
    }
    expect(await registerSerial(db, otherBranch.id)).toBe(0);
    expect(await stock(db, otherBranch.id)).toEqual(annexStock);
    expect(await branchTenders(db, otherBranch.id)).toEqual(annexTenders);
  });
});
