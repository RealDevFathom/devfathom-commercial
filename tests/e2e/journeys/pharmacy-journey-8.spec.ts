import { expect, test as base, type Page } from '@playwright/test';
import type { Client } from 'pg';

import { PHARMACY_E2E, PHARMACY_E2E_EXPECTED } from '../pharmacy-counter-fixture';
import {
  billState,
  drawerCash,
  openJourneyDatabase,
  otherBranch,
  seedJourneyBranches,
  stock,
} from './pharmacy-journey-8.fixture';

// Run both Chromium projects with --workers=1 --retries=0 against a local app and the
// existing scripts/seed-pharmacy-e2e.ts seed in a dedicated pharmacy_journey8_e2e database.
const {
  organizationId,
  branchId,
  branchName,
  cashierId,
  cashierEmail,
  adminId,
  adminPin,
  medicines: { otc },
} = PHARMACY_E2E;
const amount = PHARMACY_E2E_EXPECTED.otcStripPrice;
const amountMinor = 2_500;
const units = 10;
const openReason = 'Synthetic duplicate created at the counter';
const paidReason = 'Wrong items scanned';

const test = base.extend<{ db: Client }>({
  db: async ({ baseURL }, use) => {
    const db = await openJourneyDatabase(baseURL);
    try {
      await use(db);
    } finally {
      await db.end();
    }
  },
});

async function signIn(page: Page, email: string) {
  await page.goto('/login?callbackUrl=%2Fpharmacy%2Fcounter');
  // Toggling password visibility confirms the credentials form has hydrated.
  await expect(async () => {
    const password = page.getByLabel('Password', { exact: true });
    if ((await password.getAttribute('type')) === 'password') {
      await page.getByRole('button', { name: 'Show password' }).click();
    }
    await expect(password).toHaveAttribute('type', 'text');
  }).toPass({ timeout: 15_000 });
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(process.env.PHARMACY_E2E_ADMIN_PASSWORD!);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(/\/pharmacy\/counter$/, { timeout: 60_000 });
  await expect(page.getByRole('heading', { name: 'Counter', level: 1 })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByRole('group', { name: 'Counter status' })).toBeVisible({
    timeout: 45_000,
  });
}

const branchPicker = (page: Page) => page.getByRole('combobox', { name: 'Branch', exact: true });
const billTotal = (page: Page) => page.getByRole('complementary', { name: 'Bill total' });

async function openCashierCounter(page: Page) {
  await signIn(page, cashierEmail);
  const branch = branchPicker(page);
  await expect(branch).toHaveValue(branchId);
  await expect(branch.getByRole('option')).toHaveText([branchName]);
  // The cashier may not choose the other branch.
  await expect(branch.getByRole('option', { name: otherBranch.name })).toHaveCount(0);
  await expect(page.getByLabel('Opening cash', { exact: true })).toBeVisible();
  await page.getByLabel('Opening cash', { exact: true }).fill('0');
  await page.getByRole('button', { name: 'Open drawer', exact: true }).click();
  await expect(
    page.getByText('Cash drawer opened for this counter.', { exact: true })
  ).toBeVisible();
  await expect(page.getByLabel('Scan or search')).toBeEnabled();
}

async function addStrip(page: Page) {
  await page.getByLabel('Scan or search').fill(otc.brandName);
  const results = page.getByRole('list', { name: 'Search results' });
  await results
    .getByRole('button', { name: `Quantity or batch first: ${otc.brandName}`, exact: true })
    .click();
  const line = page.getByRole('region', { name: 'Next line' });
  const strip = line.getByRole('radio', { name: /^Strip\b/ });
  await strip.click();
  await expect(strip).toHaveAttribute('aria-checked', 'true');
  const created = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname.endsWith('/api/trpc/pharmacySales.create') &&
      response.request().method() === 'POST'
  );
  await line.getByRole('button', { name: /^Add to cart\b/ }).click();
  // Link the visible cart to the exact ID returned by the real browser action.
  const result = await (await created).json();
  const saleId = (Array.isArray(result) ? result[0] : result)?.result?.data?.json?.id;
  expect(saleId).toEqual(expect.any(String));
  const cart = page.getByRole('table', { name: 'Cart lines' });
  await expect(cart.getByRole('rowheader', { name: new RegExp('^' + otc.name) })).toBeVisible();
  await expect(cart).toContainText(amount);
  await expect(page.getByRole('list', { name: 'Batch allocation for ' + otc.name })).toContainText(
    otc.batchNumber
  );
  return saleId as string;
}

async function deviceId(page: Page) {
  const id = await page.evaluate(() => localStorage.getItem('devfathom.pharmacy.counter.device'));
  expect(id).toMatch(/^counter-/);
  return id!;
}

async function counterAction(page: Page, name: string) {
  const action = page.getByRole('button', { name, exact: true });
  const more = page.getByRole('button', { name: 'More', exact: true });
  if (page.viewportSize()!.width < 1280 && (await more.getAttribute('aria-expanded')) === 'false') {
    await more.click();
  }
  await action.click();
}

async function payCash(page: Page, saleId: string) {
  const scope =
    page.viewportSize()!.width < 1024
      ? page.locator('[aria-label="Phone payment"]')
      : billTotal(page);
  await scope.getByRole('button', { name: /^Take payment/ }).click();
  const tender = page.getByRole('dialog', { name: /^Take payment/ });
  await expect(tender.getByLabel('Cash received')).toHaveValue(amount);
  await expect(tender.getByText('Change', { exact: true }).locator('..')).toContainText('0.00');
  await tender.getByRole('button', { name: 'Take payment', exact: true }).click();
  const receipt = page.getByRole('region', { name: /^Receipt \d+ · Counter [A-Z0-9]{4}$/ });
  await expect(receipt).toBeVisible({ timeout: 20_000 });
  await expect(receipt).toContainText(otc.name);
  await expect(receipt).toContainText(amount);
  const label = /^Receipt (\d+) · (Counter [A-Z0-9]{4})$/.exec(
    (await receipt.getAttribute('aria-label'))!
  );
  expect(label, 'The paid receipt displays its number and counter').not.toBeNull();
  await page.keyboard.press('Escape');
  await expect(receipt).toBeHidden();
  return { saleId, number: Number(label![1]), counter: label![2]!, deviceId: await deviceId(page) };
}

async function findReceipt(
  page: Page,
  receipt: Awaited<ReturnType<typeof payCash>>,
  title: string
) {
  await counterAction(page, title);
  const panel = page.getByRole('dialog', { name: title, exact: true });
  await panel.getByLabel('Receipt number', { exact: true }).fill(String(receipt.number));
  await panel.getByRole('button', { name: 'Find receipt', exact: true }).click();
  await panel
    .getByRole('button', { name: new RegExp(`^Receipt ${receipt.number} ·`) })
    .filter({ hasText: receipt.counter })
    .filter({ hasText: branchName })
    .click();
  return panel;
}

async function managerTakesOver(page: Page, receipt: Awaited<ReturnType<typeof payCash>>) {
  // Same physical counter and drawer, different authenticated operator.
  await counterAction(page, 'Sign out');
  await expect(page).toHaveURL(/\/login(?:[/?]|$)/);
  await signIn(page, process.env.PHARMACY_E2E_ADMIN_EMAIL!);
  await expect(branchPicker(page).getByRole('option', { name: otherBranch.name })).toHaveCount(1);
  await branchPicker(page).selectOption(branchId);
  await expect(branchPicker(page)).toHaveValue(branchId);
  expect(await deviceId(page)).toBe(receipt.deviceId);
  const panel = await findReceipt(page, receipt, 'Returns & refunds');
  await expect(panel.getByRole('form', { name: 'Return and refund' })).toBeVisible();
  return panel;
}

function oneStripLess(before: Awaited<ReturnType<typeof stock>>) {
  return before.map((row) =>
    row.branchId === branchId ? { ...row, units: row.units - units } : row
  );
}

async function assertPaid(
  db: Client,
  receipt: Awaited<ReturnType<typeof payCash>>,
  before: Awaited<ReturnType<typeof stock>>
) {
  const paid = await billState(db, receipt.saleId);
  expect(paid.sale).toEqual({
    status: 'COMPLETED',
    receiptNumber: receipt.number,
    createdByUserId: cashierId,
  });
  expect(paid.tenders).toEqual([
    expect.objectContaining({ type: 'CASH', amountMinor, actorId: cashierId }),
  ]);
  expect(paid.refunds).toEqual([]);
  expect(await drawerCash(db, receipt.deviceId)).toEqual([
    expect.objectContaining({ kind: 'CASH_SALE', amountMinor, actorId: cashierId }),
  ]);
  expect(await stock(db)).toEqual(oneStripLess(before));
  return paid;
}

test.describe('Pharmacy journey 8', () => {
  test.skip(
    process.env.PHARMACY_E2E !== '1',
    'Requires the opt-in disposable pharmacy seed and app.'
  );
  test.describe.configure({ mode: 'default', timeout: 120_000 });
  test.use({ actionTimeout: 20_000 });

  test.beforeAll(async ({}, info) => {
    const db = await openJourneyDatabase(info.project.use.baseURL);
    try {
      await seedJourneyBranches(db);
    } finally {
      await db.end();
    }
  });

  test.beforeEach(async ({ page, browserName, baseURL }, info) => {
    expect(browserName).toBe('chromium');
    await page.setViewportSize(
      info.project.use.isMobile ? { width: 375, height: 812 } : { width: 1440, height: 900 }
    );
    const app = new URL(baseURL!);
    // Auth.js normalizes the loopback host to localhost on sign-out.
    const localOrigins = new Set([app.origin, `http://localhost:${app.port}`]);
    await page.route('**/*', async (route) => {
      if (localOrigins.has(new URL(route.request().url()).origin)) await route.continue();
      else await route.abort();
    });
  });

  test('cashier voids their open bill only after recording a reason', async ({ page, db }) => {
    await openCashierCounter(page);
    const before = await stock(db);
    expect(before).toEqual([
      { branchId, units: expect.any(Number) },
      { branchId: otherBranch.id, units: otherBranch.onHand },
    ]);
    const saleId = await addStrip(page);
    const open = await billState(db, saleId);
    expect(open.sale).toEqual({ status: 'OPEN', receiptNumber: null, createdByUserId: cashierId });
    expect(open.allocations).toEqual([
      expect.objectContaining({ quantityUnits: -units, restoredUnits: null }),
    ]);
    expect(await stock(db)).toEqual(oneStripLess(before));
    const device = await deviceId(page);

    await billTotal(page).getByRole('button', { name: 'Void', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Void this bill?' });
    const confirm = dialog.getByRole('button', { name: 'Void bill', exact: true });
    await expect(confirm).toBeDisabled();
    await expect(confirm).toHaveAccessibleDescription('Choose a reason before voiding this bill.');
    await dialog.getByRole('radio', { name: 'Other', exact: true }).check();
    await expect(confirm).toBeDisabled();
    await expect(confirm).toHaveAccessibleDescription(
      'Describe the reason before voiding this bill.'
    );
    await expect(
      dialog.getByText('A voided bill cannot be resumed.', { exact: false })
    ).toBeVisible();
    expect(await billState(db, saleId)).toEqual(open);
    expect(await stock(db)).toEqual(oneStripLess(before));
    expect(await drawerCash(db, device)).toEqual([]);

    await dialog.getByLabel('Describe the reason').fill(openReason);
    await confirm.click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('status').filter({ hasText: 'Bill voided.' })).toBeVisible();
    await expect(page.getByText('No open bill', { exact: true })).toBeVisible();
    const voided = await billState(db, saleId);
    expect(voided.sale).toEqual({ ...open.sale, status: 'VOID' });
    expect(voided.events.filter((event) => event.kind === 'VOIDED')).toEqual([
      {
        kind: 'VOIDED',
        actorId: cashierId,
        reason: openReason,
        payload: { voidReasonCode: 'OTHER', voidNote: openReason },
      },
    ]);
    expect(voided.allocations).toEqual([
      expect.objectContaining({
        quantityUnits: -units,
        restoredUnits: units,
        reversesMovementId: open.allocations[0]!.saleMovementId,
        reason: openReason,
        actorId: cashierId,
      }),
    ]);
    expect(await stock(db)).toEqual(before);
    expect(voided.tenders).toEqual([]);
    expect(voided.refunds).toEqual([]);
    expect(await drawerCash(db, device)).toEqual([]);
    await expect
      .poll(
        async () =>
          (
            await db.query(
              `SELECT "actorId", outcome, input->'voidReason' AS reason, metadata->>'branchId' AS "branchId"
       FROM audit_logs WHERE "organizationId" = $1 AND action = 'pharmacySales.transition'
         AND input->>'saleId' = $2 AND input->>'action' = 'void'`,
              [organizationId, saleId]
            )
          ).rows
      )
      .toEqual([
        {
          actorId: cashierId,
          outcome: 'SUCCESS',
          branchId,
          reason: { code: 'OTHER', note: openReason },
        },
      ]);
  });

  test('a paid receipt refuses cashier reversal and a bad PIN, then allows an approved return and refund', async ({
    page,
    db,
  }) => {
    await openCashierCounter(page);
    const before = await stock(db);
    const receipt = await payCash(page, await addStrip(page));
    const paid = await assertPaid(db, receipt, before);
    const cashierPanel = await findReceipt(page, receipt, 'Returns');
    await expect(cashierPanel.getByRole('note')).toContainText(
      'Returns and refunds need a manager or owner.'
    );
    await expect(cashierPanel.getByRole('form', { name: 'Return and refund' })).toHaveCount(0);
    expect(await billState(db, receipt.saleId)).toEqual(paid);
    await cashierPanel.getByRole('button', { name: 'Got it', exact: true }).click();

    const panel = await managerTakesOver(page, receipt);
    await panel.getByLabel('Returned lot / batch').selectOption({ index: 1 });
    await panel
      .getByRole('group', { name: 'Reason', exact: true })
      .getByRole('button', { name: 'Wrong item / strip', exact: true })
      .click();
    await expect(panel.getByLabel('Return quantity (strips)')).toHaveValue('1');
    await expect(panel.getByLabel('Refund for this return (PKR)')).toHaveValue(amount);
    const approve = panel.getByRole('button', { name: /^Restock.*Confirm return & refund$/ });
    const pin = panel.getByLabel('Your manager or owner PIN');
    await expect(approve).toBeDisabled();
    const auditSince = (await db.query<{ at: Date }>('SELECT clock_timestamp() AS at')).rows[0]!.at;
    await pin.fill('0000');
    await approve.click();
    await expect(panel.getByRole('alert')).toContainText(
      'Return not recorded. Enter your manager or owner PIN.'
    );
    await expect(pin).toHaveValue('');
    expect(await assertPaid(db, receipt, before)).toEqual(paid);

    await pin.fill(adminPin);
    await approve.click();
    await expect(panel.getByRole('status')).toContainText(
      `Return recorded and refunded: PKR ${amount}`
    );
    await expect(panel.getByRole('region', { name: 'Return and refund history' })).toContainText(
      `CASH refund: PKR ${amount}`
    );
    const refunded = await billState(db, receipt.saleId);
    // A return/refund is not a paid void: the original completed receipt is retained.
    expect(refunded.sale).toEqual(paid.sale);
    expect(refunded.tenders).toEqual(paid.tenders);
    expect(refunded.refunds).toEqual([
      {
        originalTenderId: paid.tenders[0]!.id,
        drawerSessionId: paid.tenders[0]!.drawerSessionId,
        amountMinor,
        actorId: adminId,
        reason: 'WRONG_ITEM',
      },
    ]);
    expect(refunded.events.filter((event) => event.kind === 'RETURNED')).toEqual([
      expect.objectContaining({ actorId: adminId, reason: 'WRONG_ITEM' }),
    ]);
    expect(refunded.events.filter((event) => event.kind === 'VOIDED')).toEqual([]);
    expect(await stock(db)).toEqual(before);
    expect(await drawerCash(db, receipt.deviceId)).toEqual([
      expect.objectContaining({ kind: 'CASH_SALE', amountMinor, actorId: cashierId }),
      expect.objectContaining({
        kind: 'CASH_REFUND',
        amountMinor,
        actorId: adminId,
        reason: 'WRONG_ITEM',
      }),
    ]);
    await expect
      .poll(
        async () =>
          (
            await db.query(
              `SELECT metadata FROM audit_logs
       WHERE "organizationId" = $1 AND "actorId" = $2 AND "createdAt" >= $3
         AND action = 'pharmacySales.returnAndRefund' AND metadata->>'branchId' = $4
       ORDER BY "createdAt", id`,
              [organizationId, adminId, auditSince, branchId]
            )
          ).rows
      )
      .toEqual([
        {
          metadata: expect.objectContaining({
            approverId: adminId,
            initiatedById: adminId,
            pinVerified: false,
            selfApproved: false,
            approvedAt: null,
          }),
        },
        {
          metadata: expect.objectContaining({
            approverId: adminId,
            initiatedById: adminId,
            pinVerified: true,
            selfApproved: true,
            approvedAt: expect.any(String),
          }),
        },
      ]);
  });

  test('manager can approve a true paid void from the original receipt', async ({ page, db }) => {
    await openCashierCounter(page);
    const before = await stock(db);
    const receipt = await payCash(page, await addStrip(page));
    const paid = await assertPaid(db, receipt, before);
    const cashierVoid = billTotal(page).getByRole('button', { name: 'Void', exact: true });
    await expect(cashierVoid).toBeDisabled();
    await expect(cashierVoid).toHaveAccessibleDescription(
      'This bill is closed. Start or resume an open bill to hold or void it.'
    );
    const panel = await managerTakesOver(page, receipt);
    // Develop has no paid-void action on the receipt. The bill action only enables Void
    // for OPEN (counter-console.tsx:5607), and the transition allows OPEN/HELD (sales.ts:1663).
    // A PIN-approved return/refund is covered above, but does not void the original bill.
    test.fail(true, 'Develop cannot void a completed sale, even with manager approval.');
    const voidPaidBill = panel.getByRole('button', { name: 'Void paid bill', exact: true });
    await expect(
      voidPaidBill,
      'A manager must be offered a paid void, not just a return'
    ).toBeEnabled();
    await voidPaidBill.click();
    const approval = page.getByRole('dialog', { name: 'Void this bill?' });
    await approval.getByRole('radio', { name: paidReason, exact: true }).check();
    await approval.getByLabel('Your manager or owner PIN').fill(adminPin);
    await approval.getByRole('button', { name: 'Void bill', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Bill voided.' })).toBeVisible();
    const voided = await billState(db, receipt.saleId);
    expect(voided.sale).toEqual({ ...paid.sale, status: 'VOID' });
    expect(voided.tenders).toEqual(paid.tenders);
    expect(voided.refunds).toEqual([
      expect.objectContaining({
        originalTenderId: paid.tenders[0]!.id,
        amountMinor,
        actorId: adminId,
        reason: paidReason,
      }),
    ]);
    expect(voided.events.filter((event) => event.kind === 'VOIDED')).toEqual([
      expect.objectContaining({
        actorId: adminId,
        reason: paidReason,
        payload: expect.objectContaining({ voidReasonCode: 'WRONG_ITEMS' }),
      }),
    ]);
    expect(await stock(db)).toEqual(before);
    expect(await drawerCash(db, receipt.deviceId)).toEqual([
      expect.objectContaining({ kind: 'CASH_SALE', amountMinor, actorId: cashierId }),
      expect.objectContaining({ kind: 'CASH_REFUND', amountMinor, actorId: adminId }),
    ]);
  });
});
