import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { completeWorkspaceSelection } from '../fixtures/restaurant-actor-accessibility';
import { chooseSelectField } from '../fixtures/select-field';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';
import {
  dailyEvidence,
  overflowBranch,
  receiptEvidence,
  refundAudit,
  withJourneyDatabase,
} from './pharmacy-journey-20.fixture';

/**
 * Run against the migrated, disposable database seeded by scripts/seed-pharmacy-e2e.ts
 * and a local app serving that database. Use the normal Chromium projects:
 * PLAYWRIGHT_BASE_URL=http://www.localhost:4331 bunx playwright test \
 *   tests/e2e/journeys/pharmacy-journey-20.spec.ts --workers=1
 */
const {
  branchId,
  branchName,
  adminId,
  adminPin,
  medicines: { otc, syrup },
} = PHARMACY_E2E;
const products = {
  tablet: { ...otc, term: otc.brandName, unit: 'Tablet', units: 1, price: 250 },
  strip: { ...otc, term: otc.brandName, unit: 'Strip', units: 10, price: 2_500 },
  syrup: { ...syrup, term: syrup.name, unit: 'Unit', units: 1, price: 300 },
} as const;
type ItemKey = keyof typeof products;
type Item = readonly [ItemKey, number];
const bills: ReadonlyArray<{ type: 'CASH' | 'BANK_TRANSFER'; items: readonly Item[] }> = [
  { type: 'CASH', items: [['strip', 1]] },
  { type: 'BANK_TRANSFER', items: [['syrup', 1]] },
  { type: 'CASH', items: [['tablet', 2]] },
  { type: 'CASH', items: [['syrup', 3]] },
  {
    type: 'BANK_TRANSFER',
    items: [
      ['tablet', 1],
      ['syrup', 2],
    ],
  },
  { type: 'CASH', items: [['tablet', 3]] },
  { type: 'BANK_TRANSFER', items: [['syrup', 4]] },
  { type: 'CASH', items: [['tablet', 4]] },
  { type: 'CASH', items: [['syrup', 2]] },
  {
    type: 'BANK_TRANSFER',
    items: [
      ['tablet', 2],
      ['syrup', 1],
    ],
  },
];
const refundUnits = 5;
const refundMinor = refundUnits * products.tablet.price;
const returnReason = 'Wrong item / strip';
const amount = (minor: number) => (minor / 100).toFixed(2);
const checkoutTotal = (items: readonly Item[]) =>
  items.reduce((sum, [product, quantity]) => sum + products[product].price * quantity, 0);

function card(page: Page, heading: string) {
  return page.locator('[data-slot="section-card"]').filter({
    has: page.getByRole('heading', { name: heading, exact: true }),
  });
}

function figure(page: Page, label: string, scope: Page | Locator = page) {
  return scope
    .locator('[data-slot="stat"]')
    .filter({
      has: page.getByText(label, { exact: true }),
    })
    .locator('.stat-figure');
}

function cardValue(page: Page, label: string) {
  return page
    .locator('[data-slot="section-card"]')
    .filter({ has: page.getByText(label, { exact: true }) })
    .locator('strong');
}

async function readMoney(locator: Locator, prefix: 'PKR' | 'Rs' = 'PKR') {
  // The dashboard keeps the currency and amount together with a non-breaking space.
  await expect(locator).toHaveText(new RegExp(`^${prefix}\\s[\\d,]+(?:\\.\\d{2})?$`));
  const [whole, fraction = '00'] = (await locator.innerText())
    .slice(prefix.length + 1)
    .replaceAll(',', '')
    .split('.');
  return Number(whole) * 100 + Number(fraction);
}

async function signIn(page: Page, origin: string) {
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!password) throw new Error('PHARMACY_E2E_ADMIN_PASSWORD is required.');
  await page.goto(new URL('/login', origin).href);
  // The reveal control only changes the field once the sign-in form is hydrated.
  await expect(async () => {
    const field = page.locator('input[name="password"]');
    if ((await field.getAttribute('type')) === 'password')
      await page.getByRole('button', { name: 'Show password' }).click();
    await expect(field).toHaveAttribute('type', 'text', { timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  await page.getByLabel('Email').fill(process.env.PHARMACY_E2E_ADMIN_EMAIL!);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await completeWorkspaceSelection(page, '/login', /^Fathom Pharmacy E2E$/i);
  await expect(page).toHaveURL(/\/dashboard(?:\?|$)/);
  await expect(
    page.getByRole('heading', { name: 'Sales at Fathom Pharmacy E2E', level: 1 })
  ).toBeVisible();
}

async function addItem(page: Page, [key, quantity]: Item) {
  const item = products[key];
  const search = page.getByLabel('Scan or search');
  await search.fill(item.term);
  const results = page.getByRole('list', { name: 'Search results' });
  await results.getByRole('button', { name: `Quantity or batch first: ${item.term}` }).click();

  const next = page.getByRole('region', { name: 'Next line' });
  await expect(next).toContainText(item.name);
  await next.getByRole('radio', { name: new RegExp(`^${item.unit}\\b`) }).click();
  const qty = next.getByLabel('Quantity', { exact: true });
  await qty.fill(String(quantity));
  await next.getByRole('button', { name: /^Add to cart/ }).click();
  await expect(
    page.getByRole('table', { name: 'Cart lines' }).getByRole('rowheader', {
      name: new RegExp(`^${item.name}`),
    })
  ).toBeVisible();
}

async function sell(page: Page, bill: (typeof bills)[number], index: number, reference: string) {
  for (const item of bill.items) await addItem(page, item);
  const total = amount(checkoutTotal(bill.items));
  const controls =
    (page.viewportSize()?.width ?? 0) < 1024
      ? page.getByLabel('Phone payment', { exact: true })
      : page.getByRole('complementary', { name: 'Bill total', exact: true });
  await controls.getByRole('button', { name: /^Take payment ·/ }).click();
  const payment = page.getByRole('dialog', { name: `Take payment · ${total}` });
  await expect(payment).toBeVisible();
  const submit = payment.getByRole('button', { name: 'Take payment', exact: true });
  if (bill.type === 'BANK_TRANSFER') {
    await payment.getByRole('button', { name: 'Bank transfer', exact: true }).click();
    if (index === 1) {
      await expect(submit).toBeDisabled();
      await expect(
        payment.getByText('Enter the bank transfer reference before taking payment.')
      ).toBeVisible();
    }
    // Manual evidence of a synthetic transfer. This does not initiate a bank payment.
    await payment.getByLabel('Transfer reference').fill(reference);
  } else {
    await expect(payment.getByLabel('Cash received')).toHaveValue(total);
  }
  await submit.click();

  const preview = page.getByRole('dialog', { name: /Receipt preview/ });
  const receipt = preview.getByRole('region', { name: /^Receipt \d+ · Counter [A-Z0-9]{4}$/ });
  await expect(receipt).toBeVisible({ timeout: 20_000 });
  for (const [key] of bill.items) {
    await expect(receipt).toContainText(products[key].name);
  }
  const tender = bill.type === 'CASH' ? 'Cash' : `Bank transfer · Reference "${reference}"`;
  const tenderRow = receipt.getByText(tender, { exact: true }).locator('..');
  await expect(tenderRow.getByText(total, { exact: true })).toBeVisible();
  // Each settled receipt must keep exactly one print panel across repeated counter updates.
  await expect(preview.getByRole('region', { name: 'Thermal printer' })).toHaveCount(1);
  const label = (await receipt.getAttribute('aria-label'))!;
  const [, number, counter] = /^Receipt (\d+) · (Counter [A-Z0-9]{4})$/.exec(label)!;
  await preview.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(preview).toBeHidden();
  return { number: Number(number), counter: counter! };
}

async function refund(
  page: Page,
  receipt: Awaited<ReturnType<typeof sell>>,
  verifyRefusal: () => Promise<void>
) {
  const open = page.getByRole('button', { name: 'Returns & refunds', exact: true });
  if ((page.viewportSize()?.width ?? 0) < 1280)
    await page.getByRole('button', { name: 'More', exact: true }).click();
  await open.click();
  const dialog = page.getByRole('dialog', { name: 'Returns & refunds' });
  await dialog.getByLabel('Receipt number', { exact: true }).fill(String(receipt.number));
  await dialog.getByRole('button', { name: 'Find receipt', exact: true }).click();
  await dialog
    .getByRole('button', { name: new RegExp(`^Receipt ${receipt.number} ·`) })
    .filter({ hasText: receipt.counter })
    .click();

  const lot = dialog.getByLabel('Returned lot / batch');
  const batch = lot.getByRole('option', { name: new RegExp(otc.batchNumber) });
  await expect(batch).toHaveCount(1);
  await lot.selectOption({ value: (await batch.getAttribute('value'))! });
  await dialog.getByLabel('Return quantity (strips)').fill('0');
  await dialog.getByLabel('Plus loose units').fill(String(refundUnits));
  await dialog.getByRole('button', { name: returnReason, exact: true }).click();
  await dialog
    .getByLabel('Inspection and integrity decision (optional)')
    .fill('Synthetic return, correct lot and storage confirmed');
  await expect(dialog.getByLabel('Refund for this return (PKR)')).toHaveValue(amount(refundMinor));
  const confirm = dialog.getByRole('button', { name: /^Restock.*Confirm return & refund$/ });
  const pin = dialog.getByLabel('Your manager or owner PIN');
  await expect(confirm).toBeDisabled();
  await pin.fill('0000');
  await confirm.click();
  await expect(dialog.getByRole('alert')).toContainText(
    'Return not recorded. Enter your manager or owner PIN.'
  );
  await verifyRefusal();
  await pin.fill(adminPin);
  await confirm.click();
  await expect(dialog.getByRole('status')).toContainText(
    `Return recorded and refunded: PKR ${amount(refundMinor)}`
  );
  await expect(dialog.getByRole('region', { name: 'Return and refund history' })).toContainText(
    `Cash refund: PKR ${amount(refundMinor)}`
  );
}

test.use({ actionTimeout: 15_000 });

test('owner reconciles today’s branch dashboard and reports after ten mixed sales and one refund', async ({
  page,
  baseURL,
  isMobile,
  browserName,
}) => {
  // The general Playwright config also discovers this spec in non-pharmacy suites.
  test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the dedicated synthetic pharmacy lane');
  test.setTimeout(300_000);
  expect(browserName).toBe('chromium');
  const app = new URL(baseURL!);
  expect(app.protocol).toBe('http:');
  expect(['www.localhost', 'localhost', '127.0.0.1']).toContain(app.hostname);
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === app.origin ? route.continue() : route.abort()
  );
  await page.setViewportSize(isMobile ? { width: 375, height: 812 } : { width: 1440, height: 900 });

  await withJourneyDatabase(async (db) => {
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi', dateStyle: 'short' });
    const today = day.format(new Date());
    const before = await dailyEvidence(db, today, branchId);
    const otherBefore = await dailyEvidence(db, today, overflowBranch.id);
    const empty = { totals: { bills: 0, sales: 0, cash: 0, refunds: 0 }, stock: [] };
    expect(otherBefore).toEqual(empty);
    expect(before.stock.map(({ batch }) => batch).sort()).toEqual(
      [syrup.batchId, otc.batchId].sort()
    );

    await test.step('Owner opens the drawer at the selling branch', async () => {
      await signIn(page, app.origin);
      await page.goto('/pharmacy/counter');
      await expect(page.getByRole('heading', { name: 'Counter', level: 1 })).toBeVisible();
      const branch = page.getByRole('combobox', { name: 'Branch', exact: true });
      await branch.selectOption({ label: branchName });
      await expect(branch).toHaveValue(branchId);
      await page.getByLabel('Opening cash', { exact: true }).fill('0');
      await page.getByRole('button', { name: 'Open cash drawer', exact: true }).click();
      await expect(
        page.getByText('Cash drawer opened for this counter.', { exact: true })
      ).toBeVisible();
      await expect(page.getByLabel('Scan or search')).toBeEnabled();
    });

    const references = bills.map((_, index) => `J20-${index + 1}-${randomUUID().slice(0, 8)}`);
    const receipts: Awaited<ReturnType<typeof sell>>[] = [];
    for (const [index, bill] of bills.entries()) {
      receipts.push(
        await test.step(`Complete sale ${index + 1} (${bill.type})`, () =>
          sell(page, bill, index, references[index]!))
      );
    }
    const receiptNumbers = receipts.map(({ number }) => number);
    expect(new Set(receiptNumbers).size).toBe(10);

    await test.step('Wrong PIN moves nothing, then the owner refunds and restocks five tablets', async () => {
      const start = new Date();
      const afterSales = await dailyEvidence(db, today, branchId);
      await refund(page, receipts[0]!, async () => {
        expect(await dailyEvidence(db, today, branchId)).toEqual(afterSales);
        const refused = await receiptEvidence(db, receiptNumbers);
        expect(refused.refunds).toEqual([]);
        expect(refused.returns).toEqual([]);
      });

      const ledger = await receiptEvidence(db, receiptNumbers);
      expect(ledger.sales).toEqual(
        bills.map((bill, index) => ({
          receipt: receiptNumbers[index],
          status: 'COMPLETED',
          day: today,
          actor: adminId,
          type: bill.type,
          amount: checkoutTotal(bill.items),
          reference: bill.type === 'BANK_TRANSFER' ? references[index] : null,
          units: Object.fromEntries(
            bill.items.map(([key, quantity]) => [products[key].id, products[key].units * quantity])
          ),
        }))
      );
      expect(ledger.refunds).toEqual([
        {
          receipt: receiptNumbers[0],
          type: 'CASH',
          amount: refundMinor,
          day: today,
          actor: adminId,
          reason: 'WRONG_ITEM',
          drawer_refund: refundMinor,
        },
      ]);
      expect(ledger.returns).toEqual([
        {
          units: refundUnits,
          location: PHARMACY_E2E.stockLocationId,
          batch: otc.batchId,
          actor: adminId,
        },
      ]);
      const audit = await refundAudit(db, start);
      expect(audit).toHaveLength(4);
      expect(audit[0]).toMatchObject({
        actor: adminId,
        source: 'TRPC',
        outcome: 'FAILURE',
        metadata: { policy: 'PHARMACY_REFUND_MANAGER_PIN', pinVerified: false },
      });
      expect(audit[1]).toMatchObject({
        actor: adminId,
        source: 'TRPC',
        metadata: {
          policy: 'PHARMACY_REFUND_MANAGER_PIN',
          branchId,
          approverId: adminId,
          initiatedById: adminId,
          pinVerified: false,
          selfApproved: false,
          approvedAt: null,
        },
      });
      expect(audit[2]).toMatchObject({
        actor: adminId,
        source: 'AUTH',
        outcome: 'SUCCESS',
        metadata: {
          approvalMethod: 'PIN',
          approvedAction: 'pharmacySales.returnAndRefund',
          approverId: adminId,
        },
      });
      expect(audit[3]).toMatchObject({
        actor: adminId,
        source: 'TRPC',
        outcome: 'SUCCESS',
        metadata: {
          policy: 'PHARMACY_REFUND_MANAGER_PIN',
          branchId,
          approverId: adminId,
          initiatedById: adminId,
          pinVerified: true,
          selfApproved: true,
          approvedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        },
      });
    });

    const expected = {
      bills: before.totals.bills + 10,
      sales: before.totals.sales + bills.reduce((sum, bill) => sum + checkoutTotal(bill.items), 0),
      cash:
        before.totals.cash +
        bills
          .filter(({ type }) => type === 'CASH')
          .reduce((sum, bill) => sum + checkoutTotal(bill.items), 0),
      refunds: before.totals.refunds + refundMinor,
    };
    await test.step('Database balances agree with the ten receipts and the one refund', async () => {
      const after = await dailyEvidence(db, today, branchId);
      expect(after.totals).toEqual(expected);
      const soldByBatch = new Map<string, number>();
      for (const bill of bills)
        for (const [key, quantity] of bill.items) {
          const item = products[key];
          soldByBatch.set(
            item.batchId,
            (soldByBatch.get(item.batchId) ?? 0) + item.units * quantity
          );
        }
      expect(after.stock).toEqual(
        before.stock.map(({ batch, units }) => ({
          batch,
          units: units - soldByBatch.get(batch)! + (batch === otc.batchId ? refundUnits : 0),
        }))
      );
      expect(await dailyEvidence(db, today, overflowBranch.id)).toEqual(empty);
    });

    const report =
      await test.step('Reports show exact figures for the selected date and branch', async () => {
        await page.goto('/pharmacy/reports');
        await expect(page.getByRole('heading', { name: 'Reports', level: 1 })).toBeVisible();
        await page.getByRole('link', { name: 'Operational reports', exact: true }).click();
        const filters = card(page, 'Report filters');
        const branch = filters.getByRole('combobox', { name: 'Branch', exact: true });
        const from = filters.getByLabel('From', { exact: true });
        const to = filters.getByLabel('To (included)', { exact: true });
        const apply = filters.getByRole('button', { name: 'Apply filters' });
        const kpis = card(page, 'Selected period at a glance');
        const dateLabel = new Intl.DateTimeFormat('en-GB', {
          day: 'numeric',
          month: 'short',
          timeZone: 'UTC',
        }).format(new Date(`${today}T12:00:00Z`));
        await expect(to).toHaveValue(today);
        await chooseSelectField(branch, { label: overflowBranch.name });
        await from.fill(today);
        await to.fill(today);
        await apply.click();
        await expect(
          kpis.getByText(`${dateLabel} · ${overflowBranch.name}`, { exact: true })
        ).toBeVisible();
        for (const label of ['Sales', 'Cash', 'Refunds'])
          await expect(figure(page, label, kpis)).toHaveText('PKR 0.00');

        await chooseSelectField(branch, { label: branchName });
        await apply.click();
        await expect(kpis.getByText(`${dateLabel} · ${branchName}`, { exact: true })).toBeVisible();
        const params = new URL(page.url()).searchParams;
        expect([params.get('branch'), params.get('from'), params.get('to')]).toEqual([
          branchId,
          today,
          today,
        ]);
        for (const [label, value] of [
          ['Sales', expected.sales],
          ['Cash', expected.cash],
          ['Refunds', expected.refunds],
        ] as const)
          expect(await readMoney(figure(page, label, kpis))).toBe(value);
        return {
          sales: await readMoney(figure(page, 'Sales', kpis)),
          margin: await readMoney(figure(page, 'Gross margin', kpis)),
          refunds: await readMoney(figure(page, 'Refunds', kpis)),
        };
      });

    await test.step('Dashboard narrows the branch scope from two branches to one', async () => {
      await page.goto('/dashboard');
      await expect(
        page.getByRole('heading', { name: 'Sales at Fathom Pharmacy E2E' })
      ).toBeVisible();
      await expect(page.getByRole('img', { name: /^\d+ of 2 pharmacists on duty$/ })).toBeVisible();

      const branches = page.getByRole('group', { name: 'Dashboard branch' });
      const overflow = branches.getByRole('button', { name: overflowBranch.name, exact: true });
      await overflow.click();
      await expect(overflow).toHaveAttribute('aria-pressed', 'true');
      await expect(
        page.getByRole('heading', { name: `Sales at ${overflowBranch.name}` })
      ).toBeVisible();
      await expect(page.getByRole('img', { name: /^\d+ of 1 pharmacists on duty$/ })).toBeVisible();
    });

    await test.step('Dashboard shows the same monetary figures for today and this branch', async () => {
      const dashboardMoney = (label: string) => cardValue(page, label);
      await expect(dashboardMoney('Sales today')).toHaveText(/^Rs\s0(?:\.00)?$/);
      await expect(dashboardMoney('Refunds today')).toHaveText(/^Rs\s0(?:\.00)?$/);

      const branch = page
        .getByRole('group', { name: 'Dashboard branch' })
        .getByRole('button', { name: branchName, exact: true });
      await branch.click();
      await expect(branch).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByRole('heading', { name: `Sales at ${branchName}` })).toBeVisible();
      const scope = page.getByRole('img', { name: /^\d+ of 1 pharmacists on duty$/ });
      await expect(scope).toBeVisible();
      await expect(dashboardMoney('Sales today')).toHaveText(/^Rs\s[1-9][\d,]*(?:\.\d{2})?$/);
      const dashboard = {
        branches: Number((await scope.getAttribute('aria-label'))?.match(/ of (\d+) /)?.[1]),
        sales: await readMoney(dashboardMoney('Sales today'), 'Rs'),
        margin: await readMoney(dashboardMoney('Margin today'), 'Rs'),
        refunds: await readMoney(dashboardMoney('Refunds today'), 'Rs'),
      };
      const expectedDashboard = { branches: 1, ...report };
      await test.info().attach('dashboard-report-parity', {
        body: JSON.stringify({ day: today, branch: branchName, dashboard, expectedDashboard }),
        contentType: 'application/json',
      });
      expect(dashboard).toEqual(expectedDashboard);

      const chart = page.getByRole('region', { name: 'Sales and margin by day' });
      const latest = chart.getByRole('button').last();
      await latest.focus();
      await expect(latest).toHaveAttribute('aria-pressed', 'true');
      const readout = chart.getByRole('status');
      await expect(readout).toContainText('Today so far');
      for (const metric of ['Sales', 'Margin']) {
        const value = await dashboardMoney(metric + ' today').innerText();
        await expect(readout).toContainText(`${metric} ${value}`);
      }
    });
  });
});
