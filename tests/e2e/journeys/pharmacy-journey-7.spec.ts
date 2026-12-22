import { expect, test as base, type Page } from '@playwright/test';

import { PHARMACY_E2E, PHARMACY_E2E_EXPECTED } from '../pharmacy-counter-fixture';
import { counterLabel } from '../../../src/lib/pharmacy/counter-label';
import {
  journeyDatabase,
  paidSale,
  refundEffects,
  returnAudit,
  secondBranch,
  seedJourney,
  stock,
} from './pharmacy-journey-7-fixture';

// Run against the local app after scripts/seed-pharmacy-e2e.ts, using the two
// Chromium projects in playwright.config.ts. Use separate workers or processes
// only with the fixture lock: both viewport projects use the same seeded shelf.
const test = base.extend({
  viewport: async ({ isMobile }, provide) => {
    await provide(isMobile ? { width: 375, height: 812 } : { width: 1440, height: 900 });
  },
  launchOptions: async ({ launchOptions }, provide) => {
    // The normal runner installs Playwright Chromium. A sandbox with an existing
    // Chromium executable can use that instead.
    await provide({
      ...launchOptions,
      executablePath: process.env.PHARMACY_JOURNEY_CHROMIUM ?? launchOptions.executablePath,
    });
  },
});

test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy seed and local app.');

test.setTimeout(120_000);

const { branchId, branchName, adminId, cashierId, cashierEmail, medicines } = PHARMACY_E2E;
const { otc, syrup } = medicines;
const refundMinor = 2_500;
const saleMinor = 2_800;
const refundAmount = PHARMACY_E2E_EXPECTED.otcStripPrice;

async function signIn(page: Page, email: string, password: string) {
  await page.goto('/login?callbackUrl=%2Fpharmacy%2Fcounter');
  const passwordField = page.getByLabel('Password', { exact: true });
  // Toggle visibility as a user would. The changed input type proves hydration
  // before submitting the real form.
  await expect(async () => {
    if ((await passwordField.getAttribute('type')) === 'password') {
      await page.getByRole('button', { name: 'Show password' }).click({ timeout: 2_000 });
    }
    await expect(passwordField).toHaveAttribute('type', 'text', { timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  await page.getByLabel('Email', { exact: true }).fill(email);
  await passwordField.fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const chooser = page.getByText('Choose a workspace', { exact: true });
  await expect(async () => {
    if (await chooser.isVisible()) {
      await page.getByRole('button', { name: /Fathom Pharmacy E2E/ }).click();
    }
    await expect(page).toHaveURL(/\/pharmacy\/counter(?:[/?]|$)/, { timeout: 2_000 });
  }).toPass({ timeout: 60_000 });
  await expect(page.getByRole('heading', { name: 'Counter', level: 1 })).toBeVisible();
  await expect(page.getByLabel('Branch', { exact: true })).toHaveValue(branchId, {
    timeout: 45_000,
  });
}

async function counterAction(page: Page, name: string) {
  // On develop the same actions move into the More disclosure below 1280px.
  // Limit this locator to the counter action bar, not workspace navigation.
  const actions = page.locator('#counter-actions');
  if (!(await actions.getByRole('button', { name, exact: true }).isVisible())) {
    const more = page.locator('button[aria-controls="counter-actions"]');
    if ((await more.getAttribute('aria-expanded')) === 'false') await more.click();
  }
  await actions.getByRole('button', { name, exact: true }).click();
}

async function addLine(page: Page, name: string, unitKey: 'F4' | 'F5') {
  const search = page.getByLabel('Scan or search');
  await search.fill(name);
  await page
    .getByRole('list', { name: 'Search results' })
    .getByRole('listitem')
    .filter({ hasText: name })
    .getByRole('button', { name: /^Quantity or batch first:/ })
    .click({ timeout: 15_000 });
  const nextLine = page.getByRole('region', { name: 'Next line' });
  await expect(nextLine).toContainText(name);
  const unit = nextLine.getByRole('radio', { name: new RegExp(unitKey + '$') });
  await unit.click();
  await expect(unit).toBeChecked();
  await nextLine.getByRole('button', { name: /^Add to cart/ }).click();
  await expect(
    page
      .getByRole('table', { name: 'Cart lines' })
      .getByRole('rowheader', { name: new RegExp(name) })
  ).toBeVisible({ timeout: 15_000 });
}

async function findReceipt(page: Page, title: string, number: string, label: string) {
  await counterAction(page, title);
  const dialog = page.getByRole('dialog', { name: title, exact: true });
  await dialog.getByLabel('Receipt number', { exact: true }).fill(number);
  await dialog.getByRole('button', { name: 'Find receipt', exact: true }).click();
  const match = dialog
    .getByRole('button', { name: new RegExp('^Receipt ' + number + ' ·') })
    .filter({ hasText: label })
    .filter({ hasText: branchName });
  await expect(match).toBeVisible();
  return { dialog, match };
}

test('journey 7: cashier hands off a one-line cash return to the owner at the same till', async ({
  page,
  baseURL,
  viewport,
  isMobile,
  browserName,
}) => {
  expect(browserName).toBe('chromium');
  expect(viewport).toEqual(isMobile ? { width: 375, height: 812 } : { width: 1440, height: 900 });
  const db = journeyDatabase(baseURL);
  await db.connect();
  try {
    // Serializes both projects even when Playwright schedules them concurrently.
    await db.query('SELECT pg_advisory_lock(742007)');
    await seedJourney(db);
    await db.query("SELECT set_config('app.current_organization_id', $1, false)", [
      PHARMACY_E2E.organizationId,
    ]);
    const initialStock = await stock(db);
    expect(initialStock.reserve).toEqual({
      lotId: secondBranch.lotId,
      units: secondBranch.onHandUnits,
    });

    const ownerEmail = process.env.PHARMACY_E2E_ADMIN_EMAIL!;
    const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD!;
    expect(ownerEmail).toMatch(/\.(?:invalid|test)$/);
    expect(password).toBeTruthy();

    const { receiptNumber, device, label } =
      await test.step('Cashier pays a two-line bill in cash', async () => {
        await signIn(page, cashierEmail, password);
        await expect(page.getByRole('option', { name: secondBranch.name })).toHaveCount(1);
        const openingCash = page.getByLabel('Opening cash', { exact: true });
        await expect(
          page.getByText(/Ask a manager or owner to declare any opening float/)
        ).toBeVisible();
        await openingCash.fill('0');
        await expect(openingCash).toHaveValue('0');
        await page.getByRole('button', { name: 'Open cash drawer', exact: true }).click();
        await expect(page.getByLabel('Scan or search')).toBeEnabled();

        await addLine(page, otc.name, 'F4'); // One strip = 10 canonical units.
        await addLine(page, syrup.name, 'F5'); // One loose unit, not a whole bottle.
        await page.keyboard.press('F9');
        const payment = page.getByRole('dialog', { name: /^Take payment/ });
        await expect(payment.getByLabel('Cash received')).toHaveValue('28.00');
        await payment.getByRole('button', { name: 'Take payment', exact: true }).click();

        const receipt = page.getByRole('region', { name: /^Receipt \d+ · Counter [A-Z0-9]{4}$/ });
        await expect(receipt).toContainText(otc.name);
        await expect(receipt).toContainText(syrup.name);
        await expect(receipt).toContainText('28.00');
        const name = await receipt.getAttribute('aria-label');
        const receiptNumber = name!.match(/^Receipt (\d+) ·/)![1]!;
        const device = await page.evaluate(() =>
          localStorage.getItem('devfathom.pharmacy.counter.device')
        );
        expect(device).toMatch(/^counter-/);
        const label = counterLabel(device);
        expect(label).not.toBeNull();
        expect(name).toContain(label!);
        await page.keyboard.press('Escape');
        await expect(receipt).toBeHidden();
        return { receiptNumber, device: device!, label: label! };
      });

    const sale = await paidSale(db, Number(receiptNumber), device);
    expect(sale).toMatchObject({
      actorId: cashierId,
      status: 'COMPLETED',
      type: 'CASH',
      amountMinor: saleMinor,
      cashReceivedMinor: saleMinor,
      changeGivenMinor: 0,
      drawerId: expect.any(String),
      openingFloatMinor: 0,
    });
    const paidStock = {
      returned: { ...initialStock.returned, units: initialStock.returned.units - 10 },
      kept: { ...initialStock.kept, units: initialStock.kept.units - 1 },
      reserve: initialStock.reserve,
    };
    expect(await stock(db)).toEqual(paidStock);
    const paidDrawer = [{ kind: 'CASH_SALE', amountMinor: saleMinor, actorId: cashierId }];
    const unpaidReturn = { returns: [], refunds: [], drawer: paidDrawer };
    expect(await refundEffects(db, sale)).toEqual(unpaidReturn);

    await test.step('Refuse the receipt at the other branch and refuse cashier approval', async () => {
      const branch = page.getByLabel('Branch', { exact: true });
      await branch.selectOption(secondBranch.id);
      await expect(branch).toHaveValue(secondBranch.id);
      const wrongBranch = await findReceipt(page, 'Returns', receiptNumber, label);
      await expect(wrongBranch.match).toContainText('Switch to this branch to record a return.');
      await expect(wrongBranch.match).toBeDisabled();
      await page.keyboard.press('Escape');
      await expect(wrongBranch.dialog).toBeHidden();

      await branch.selectOption(branchId);
      await expect(page.getByText('Drawer open', { exact: true })).toBeVisible();
      const home = await findReceipt(page, 'Returns', receiptNumber, label);
      await home.match.click();
      await expect(
        home.dialog.getByRole('heading', { name: 'Ask a manager or owner to record this return' })
      ).toBeVisible();
      await expect(home.dialog.getByRole('note')).toContainText(
        'Returns and refunds need a manager or owner.'
      );
      await expect(home.dialog.getByRole('form', { name: 'Return and refund' })).toHaveCount(0);
      await expect(
        home.dialog.getByRole('button', { name: /Confirm return & refund/ })
      ).toHaveCount(0);
      await home.dialog.getByRole('button', { name: 'Got it' }).click();
      await expect(home.dialog).toBeHidden();
      expect(await stock(db)).toEqual(paidStock);
      expect(await refundEffects(db, sale)).toEqual(unpaidReturn);
    });

    await test.step('Owner approves only the inspected strip and pays from the cashier’s drawer', async () => {
      // A real account change on the same browser/till, not an injected permission.
      await counterAction(page, 'Sign out');
      await expect(page).toHaveURL(/\/login/);
      await signIn(page, ownerEmail, password);
      await expect(page.getByText('Drawer open', { exact: true })).toBeVisible();
      const owner = await findReceipt(page, 'Returns & refunds', receiptNumber, label);
      await owner.match.click();
      const form = owner.dialog.getByRole('form', { name: 'Return and refund' });
      const soldLine = form.getByLabel('Sold line');
      const returnedOption = soldLine.getByRole('option', { name: new RegExp(otc.name) });
      const keptOption = soldLine.getByRole('option', { name: new RegExp(syrup.name) });
      await expect(keptOption).toBeEnabled();
      const lineId = await returnedOption.getAttribute('value');
      expect(lineId).toBeTruthy();
      await soldLine.selectOption(lineId!);
      await form.getByLabel('Returned lot / batch').selectOption(initialStock.returned.lotId);
      await form.getByLabel('Return quantity (strips)').fill('1');
      const reason = form.getByRole('button', { name: 'Wrong item / strip', exact: true });
      await reason.click();
      const inspection = 'Packaging intact and storage verified';
      await form.getByLabel('Inspection and integrity decision (optional)').fill(inspection);
      const amount = form.getByLabel('Refund for this return (PKR)');
      await expect(amount).toHaveValue(refundAmount);
      const pin = form.getByLabel('Your manager or owner PIN');
      const restock = form.getByRole('button', { name: /^Restock.*Confirm return & refund$/ });

      // Even signed in as the owner, a fresh PIN is required for this action.
      await expect(restock).toBeDisabled();
      await pin.fill('0000');
      await restock.click();
      await expect(owner.dialog.getByRole('alert')).toContainText(
        'Return not recorded. Enter your manager or owner PIN.'
      );
      await expect(pin).toHaveValue('');
      expect(await stock(db)).toEqual(paidStock);
      expect(await refundEffects(db, sale)).toEqual(unpaidReturn);

      await pin.fill(PHARMACY_E2E.adminPin);
      await restock.click();
      await expect(
        owner.dialog.getByRole('status').filter({ hasText: 'Return recorded and refunded' })
      ).toHaveText(
        `Return recorded and refunded: PKR ${refundAmount}. Loyalty tender refunds restore redeemed points. Reprint the receipt below.`
      );
      const history = owner.dialog.getByRole('region', { name: 'Return and refund history' });
      await expect(history).toContainText(`10 units · RESTOCK: ${inspection}`);
      await expect(
        history.getByText(`CASH refund: PKR ${refundAmount}`, { exact: true })
      ).toBeVisible();
      await expect(returnedOption).toBeDisabled();
      await expect(keptOption).toBeEnabled();
    });

    await test.step('Reconcile both shelves, the original cash tender, drawer, and approval audit', async () => {
      expect(await stock(db)).toEqual({ ...paidStock, returned: initialStock.returned });
      expect(await paidSale(db, Number(receiptNumber), device)).toEqual(sale);
      expect(await refundEffects(db, sale)).toEqual({
        returns: [
          {
            medicineId: otc.id,
            branchId,
            actorId: adminId,
            inventoryLotId: initialStock.returned.lotId,
            stockLocationId: PHARMACY_E2E.stockLocationId,
            canonicalUnits: 10,
            kind: 'RETURN',
            disposition: 'AVAILABLE',
            quantityUnits: 10,
          },
        ],
        refunds: [
          {
            branchId,
            actorId: adminId,
            originalTenderId: sale.tenderId,
            drawerSessionId: sale.drawerId,
            amountMinor: refundMinor,
          },
        ],
        drawer: [
          ...paidDrawer,
          { kind: 'CASH_REFUND', amountMinor: refundMinor, actorId: adminId },
        ],
      });
      await expect
        .poll(() => returnAudit(db, initialStock.returned.lotId, sale.tenderId))
        .toEqual([
          {
            actorId: adminId,
            action: 'pharmacySales.returnAndRefund',
            // A blocked PIN is a normal RPC response, but is not an approval.
            outcome: 'SUCCESS',
            pinRedacted: true,
            metadata: expect.objectContaining({
              branchId,
              policy: 'PHARMACY_REFUND_MANAGER_PIN',
              approverId: adminId,
              initiatedById: adminId,
              pinVerified: false,
              selfApproved: false,
              approvedAt: null,
            }),
          },
          {
            actorId: adminId,
            action: 'pharmacySales.returnAndRefund',
            outcome: 'SUCCESS',
            pinRedacted: true,
            metadata: expect.objectContaining({
              branchId,
              policy: 'PHARMACY_REFUND_MANAGER_PIN',
              approverId: adminId,
              initiatedById: adminId,
              pinVerified: true,
              selfApproved: true,
              approvedAt: expect.any(String),
            }),
          },
        ]);
    });
  } finally {
    // Closing the connection also releases the fixture's advisory lock.
    await db.end();
  }
});
