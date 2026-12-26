import {
  expect as playwrightExpect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
} from '@playwright/test';

import { completeWorkspaceSelection } from '../fixtures/restaurant-actor-accessibility';
import { chooseSelectField } from '../fixtures/select-field';
import {
  bill,
  payee,
  paymentReference,
  password,
  seedJourney22,
} from './pharmacy-journey-22.fixture';

// Run just this file with the root Playwright config and PHARMACY_E2E=1. Both Chromium projects
// use a migrated, dedicated pharmacy_journey22_e2e database and a loopback app. Cash is a record
// of a synthetic offline payment, not a charge, and the browser never contacts outside services.
const accounts = '/pharmacy/accounts';
const aging = `${accounts}/ap-aging`;
const heading = 'Supplier expense invoice aging';
const amount = '123.45';
const expect = playwrightExpect.configure({ timeout: 15_000 });
type Pharmacy = Awaited<ReturnType<typeof seedJourney22>>;

const journey = test.extend<{ pharmacy: Pharmacy; origin: URL }>({
  pharmacy: async ({}, provide) => {
    await provide(await seedJourney22());
  },
  origin: async ({ baseURL }, provide) => {
    const origin = baseURL && new URL(baseURL);
    if (
      !origin ||
      origin.protocol !== 'http:' ||
      !['127.0.0.1', 'localhost'].includes(origin.hostname)
    ) {
      throw new Error('Journey 22 requires an HTTP loopback Playwright base URL.');
    }
    await provide(origin);
  },
});

journey.use({ serviceWorkers: 'block' });
journey.describe.configure({ mode: 'default', timeout: 180_000, retries: 0 });

function tenantOrigin(origin: URL, pharmacy: Pharmacy) {
  const url = new URL(origin);
  url.hostname = `${pharmacy.slug}.localhost`;
  return url.origin;
}

async function stayLocal(context: BrowserContext, origin: string) {
  await context.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
  );
}

async function signIn(page: Page, origin: string, email: string) {
  await stayLocal(page.context(), origin);
  await page.goto(`${origin}/login?callbackUrl=${encodeURIComponent(accounts)}`);
  const input = page.locator('input[name="password"]');
  // A real visibility toggle proves the login form is hydrated before submitting credentials.
  await expect(async () => {
    if ((await input.getAttribute('type')) === 'password') {
      await page.getByRole('button', { name: 'Show password' }).click();
    }
    await expect(input).toHaveAttribute('type', 'text', { timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Hide password' }).click();
  await page.getByLabel('Email').fill(email);
  await input.fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await completeWorkspaceSelection(page, '/login', /Journey 22 Synthetic Pharmacy/);
  await expect(page.getByRole('heading', { name: 'Accounts', exact: true })).toBeVisible();
  await page.getByRole('link', { name: heading, exact: false }).click();
  await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible({
    timeout: 60_000, // The first authenticated request may compile the AP route in next dev.
  });
}

async function showBranch(page: Page, branch: Pharmacy['north'] | Pharmacy['south']) {
  const select = page.getByRole('combobox', { name: 'Branch', exact: true });
  await chooseSelectField(select, { label: branch.name });
  await page.getByRole('button', { name: 'Show aging' }).click();
  await expect(page).toHaveURL(
    (url) => url.pathname === aging && url.searchParams.get('branch') === branch.id
  );
  await expect(select.getByText(branch.name, { exact: true })).toBeVisible();
  await expect(page.getByText(/^As of the end of /)).toBeVisible();
}

async function fillInvoice(form: Locator, reference: string) {
  await form.getByLabel('Payee', { exact: true }).fill(payee);
  await form.getByLabel("Payee's invoice number").fill(bill.supplierReference);
  await form.getByLabel('Our reference').fill(reference);
  // Use the application's workspace date, not the browser runner's local clock.
  const invoiceDate = await form.getByLabel('Invoice date').inputValue();
  await form.getByLabel('Due date').fill(invoiceDate);
  await form.getByLabel('Amount', { exact: true }).fill(amount);
  await form
    .getByLabel('What it was for')
    .fill('Synthetic refrigeration maintenance, no stock received');
  await form.getByLabel('Evidence reference').fill('Synthetic job sheet J22-01');
}

const openBill = (page: Page) =>
  page.getByRole('row').filter({
    has: page.getByRole('rowheader', { name: bill.reference, exact: true }),
  });

async function recordInvoice(page: Page) {
  const form = page.getByRole('form', { name: 'Record invoice' });
  await fillInvoice(form, bill.reference);
  await form.getByRole('button', { name: 'Record invoice' }).click();
  await expect(
    form.getByText(`Invoice ${bill.reference} recorded and posted to accounts payable.`)
  ).toBeVisible();
  await expect(openBill(page)).toBeVisible();
  await expect(
    openBill(page)
      .getByRole('cell')
      .filter({ hasText: /^123\.45$/ })
  ).toBeVisible();
  await expect(openBill(page).getByRole('cell', { name: payee, exact: true })).toBeVisible();
  await expect(
    openBill(page).getByRole('cell', { name: bill.supplierReference, exact: true })
  ).toBeVisible();
}

async function fillPayment(page: Page, paid: string) {
  const form = page.getByRole('form', { name: 'Record payment' });
  const label = `${bill.reference} · ${payee} · ${bill.supplierReference} · PKR ${amount} outstanding`;
  await chooseSelectField(form.getByRole('combobox', { name: 'Invoice', exact: true }), { label });
  await chooseSelectField(form.getByRole('combobox', { name: 'Paid from' }), { label: 'Cash' });
  await form.getByLabel('Amount paid').fill(paid);
  await form.getByLabel('Payment reference', { exact: true }).fill(paymentReference);
  return form;
}

async function paymentState({ read, organizationId }: Pharmacy) {
  return read(async (db) => ({
    settlements: (
      await db.query(
        `SELECT id, "invoiceId", "branchId", "transactionId", "amountMinor", "fundingAccount", status,
         "createdByUserId" FROM pharmacy_ap_invoice_settlements WHERE "organizationId" = $1`,
        [organizationId]
      )
    ).rows,
    transactions: (
      await db.query(
        `SELECT id, "branchId", "journalEntryId", reference, kind, status, currency, "amountMinor",
         "createdByUserId" FROM pharmacy_bookkeeping_transactions WHERE "organizationId" = $1`,
        [organizationId]
      )
    ).rows,
    audits: (
      await db.query(
        `SELECT action, outcome, "actorId", "targetId", "targetLabel", result, metadata->>'branchId' AS "branchId"
       FROM audit_logs WHERE "organizationId" = $1 AND category = 'PHARMACY_FINANCE'
        AND operation = 'EXECUTE' AND action IN ('pharmacyApInvoices.record', 'pharmacyApInvoices.pay')
       ORDER BY action DESC`,
        [organizationId]
      )
    ).rows,
  }));
}

function readInvoices({ read, organizationId }: Pharmacy) {
  return read(
    async (db) =>
      (
        await db.query(
          `SELECT id, "branchId", reference, "payeeName", "supplierInvoiceRef", status, "amountMinor",
       currency, "createdByUserId", "journalEntryId" FROM pharmacy_ap_invoices WHERE "organizationId" = $1`,
          [organizationId]
        )
      ).rows
  );
}

async function expectJournal(
  pharmacy: Pharmacy,
  entryId: string,
  source: {
    actorId: string;
    kind: string;
    id: string;
    debit: string;
    credit: string;
  }
) {
  const rows = await pharmacy.read(
    async (db) =>
      (
        await db.query(
          `SELECT e."sourceKind", e."sourceId", e."actorId", e.currency, e."branchId",
       l."branchId" AS "lineBranchId", l."accountCode", l.side, l."amountMinor"
     FROM finance_journal_entries e JOIN finance_journal_lines l
       ON l."organizationId" = e."organizationId" AND l."entryId" = e.id
     WHERE e."organizationId" = $1 AND e.id = $2
     ORDER BY CASE WHEN l.side = 'DEBIT' THEN 0 ELSE 1 END`,
          [pharmacy.organizationId, entryId]
        )
      ).rows
  );
  const common = {
    sourceKind: source.kind,
    sourceId: source.id,
    actorId: source.actorId,
    currency: 'PKR',
    branchId: pharmacy.north.id,
    lineBranchId: pharmacy.north.id,
    amountMinor: bill.minor,
  };
  expect(rows).toEqual([
    { ...common, accountCode: source.debit, side: 'DEBIT' },
    { ...common, accountCode: source.credit, side: 'CREDIT' },
  ]);
}

function viewportFor(isMobile: boolean) {
  return isMobile ? { width: 375, height: 812 } : { width: 1440, height: 900 };
}

journey(
  'finance records a supplier bill and a second person pays it in the right branch',
  async ({ page, browser, browserName, isMobile, pharmacy, origin }) => {
    expect(browserName).toBe('chromium');
    const viewport = viewportFor(isMobile);
    await page.setViewportSize(viewport);
    const workspace = tenantOrigin(origin, pharmacy);
    const branches = [pharmacy.north, pharmacy.south];
    const startingStock = {
      balances: branches.map(({ id, units }) => ({
        branchId: id,
        disposition: 'AVAILABLE',
        onHandUnits: units,
        sealedPacks: units / 10,
        looseUnits: 0,
      })),
      movements: branches.map(({ id, units }) => ({
        branchId: id,
        kind: 'OPENING',
        quantityUnits: units,
      })),
    };
    expect(await pharmacy.stock()).toEqual(startingStock);
    await signIn(page, workspace, pharmacy.maker.email);
    await showBranch(page, pharmacy.north);
    await recordInvoice(page);

    await test.step('refuse a second bill with the same payee invoice number', async () => {
      const form = page.getByRole('form', { name: 'Record invoice' });
      await fillInvoice(form, 'J22-DUPLICATE');
      await form.getByRole('button', { name: 'Record invoice' }).click();
      await expect(form.getByRole('alert')).toHaveText(
        "This payee's invoice number is already recorded and not reversed."
      );
      await expect(form.getByLabel('Our reference')).toHaveValue('J22-DUPLICATE');
      await expect(openBill(page)).toBeVisible();
      expect(await readInvoices(pharmacy)).toHaveLength(1);
    });

    const payerContext = await browser.newContext({
      viewport,
      isMobile,
      hasTouch: isMobile,
      serviceWorkers: 'block',
    });
    try {
      const payer = await payerContext.newPage();
      await signIn(payer, workspace, pharmacy.payer.email);
      await showBranch(payer, pharmacy.south);
      await expect(payer.getByRole('heading', { name: 'Nothing outstanding' })).toBeVisible();
      await expect(payer.getByRole('form', { name: 'Record payment' })).toHaveCount(0);
      await showBranch(payer, pharmacy.north);
      await expect(openBill(payer)).toBeVisible();

      const form = await fillPayment(payer, '123.46');
      await test.step('refuse payment above the outstanding balance without posting money', async () => {
        await form.getByRole('button', { name: 'Record payment' }).click();
        await expect(form.getByRole('alert')).toHaveText(
          'The payment is more than the invoice still owed at that time. Nothing was saved.'
        );
        await expect(form.getByLabel('Amount paid')).toHaveValue('123.46');
        await expect(openBill(payer)).toBeVisible();
        expect(await paymentState(pharmacy)).toMatchObject({ settlements: [], transactions: [] });
      });
      await form.getByLabel('Amount paid').fill(amount);
      await form.getByRole('button', { name: 'Record payment' }).click();
      // A fully paid bill leaves the aging and unmounts the payment form and its status line.
      await expect(payer.getByRole('heading', { name: 'Nothing outstanding' })).toBeVisible();
      await expect(
        payer.getByText(/^No supplier expense invoice for this branch was open at the end of /)
      ).toBeVisible();
      await expect(openBill(payer)).toHaveCount(0);
      await expect(form).toHaveCount(0);
    } finally {
      await payerContext.close();
    }

    const invoices = await readInvoices(pharmacy);
    expect(invoices).toEqual([
      expect.objectContaining({
        branchId: pharmacy.north.id,
        reference: bill.reference,
        payeeName: payee,
        supplierInvoiceRef: bill.supplierReference,
        amountMinor: bill.minor,
        currency: 'PKR',
        status: 'POSTED',
        createdByUserId: pharmacy.maker.id,
      }),
    ]);
    const [invoice] = invoices;
    const { transactions, settlements, audits } = await paymentState(pharmacy);
    expect(transactions).toEqual([
      expect.objectContaining({
        branchId: pharmacy.north.id,
        reference: paymentReference,
        kind: 'SUPPLIER_PAYMENT',
        status: 'POSTED',
        currency: 'PKR',
        amountMinor: bill.minor,
        createdByUserId: pharmacy.payer.id,
      }),
    ]);
    const [transaction] = transactions;
    expect(settlements).toEqual([
      expect.objectContaining({
        invoiceId: invoice.id,
        branchId: pharmacy.north.id,
        transactionId: transaction.id,
        amountMinor: bill.minor,
        fundingAccount: 'CASH',
        status: 'ACTIVE',
        createdByUserId: pharmacy.payer.id,
      }),
    ]);
    expect(audits).toEqual([
      {
        action: 'pharmacyApInvoices.record',
        outcome: 'SUCCESS',
        actorId: pharmacy.maker.id,
        targetId: invoice.id,
        targetLabel: bill.reference,
        branchId: pharmacy.north.id,
        result: {
          status: 'POSTED',
          amountMinor: bill.minor,
          entryId: invoice.journalEntryId,
          replayed: false,
        },
      },
      {
        action: 'pharmacyApInvoices.pay',
        outcome: 'SUCCESS',
        actorId: pharmacy.payer.id,
        targetId: settlements[0].id,
        targetLabel: paymentReference,
        branchId: pharmacy.north.id,
        result: {
          status: 'ACTIVE',
          invoiceId: invoice.id,
          transactionId: transaction.id,
          amountMinor: bill.minor,
          replayed: false,
        },
      },
    ]);
    await expectJournal(pharmacy, invoice.journalEntryId, {
      kind: 'PHARMACY_AP_INVOICE',
      id: invoice.id,
      actorId: pharmacy.maker.id,
      debit: 'OPERATING_EXPENSE',
      credit: 'ACCOUNTS_PAYABLE',
    });
    await expectJournal(pharmacy, transaction.journalEntryId, {
      kind: 'PHARMACY_BOOKKEEPING_TRANSACTION',
      id: transaction.id,
      actorId: pharmacy.payer.id,
      debit: 'ACCOUNTS_PAYABLE',
      credit: 'CASH',
    });
    expect(await paymentApprovals(pharmacy)).toEqual([]);
    expect(await pharmacy.stock()).toEqual(startingStock);
  }
);

journey(
  'the maker cannot approve and post their own supplier payment',
  async ({ page, browserName, isMobile, pharmacy, origin }) => {
    expect(browserName).toBe('chromium');
    await page.setViewportSize(viewportFor(isMobile));
    await signIn(page, tenantOrigin(origin, pharmacy), pharmacy.maker.email);
    await showBranch(page, pharmacy.north);
    await recordInvoice(page);
    const form = await fillPayment(page, amount);
    const submit = form.getByRole('button', { name: 'Record payment' });
    await expect(submit).toHaveAccessibleDescription(/another person must post the payment/);
    await submit.click();
    await expect(form.getByRole('alert')).toHaveText(
      'Someone else must post a payment you recorded.'
    );
    await expect(openBill(page)).toBeVisible();
    const { settlements, transactions, audits } = await paymentState(pharmacy);
    expect(settlements).toEqual([]);
    expect(transactions).toEqual([]);
    expect(audits.map(({ action }) => action)).toEqual(['pharmacyApInvoices.record']);
    expect(await paymentApprovals(pharmacy)).toEqual([]);
  }
);

function paymentApprovals({ read, organizationId }: Pharmacy) {
  return read(
    async (db) =>
      (
        await db.query(
          `SELECT "actorId", metadata FROM audit_logs WHERE "organizationId" = $1
       AND action = 'pharmacyApInvoices.pay.approved' AND outcome = 'SUCCESS'`,
          [organizationId]
        )
      ).rows
  );
}

journey(
  'an eligible administrator sees the self-approval notice and their payment is audited once',
  async ({ page, isMobile, pharmacy, origin }) => {
    await page.setViewportSize(viewportFor(isMobile));
    await signIn(page, tenantOrigin(origin, pharmacy), pharmacy.admin.email);
    await showBranch(page, pharmacy.north);
    await recordInvoice(page);
    const form = await fillPayment(page, amount);
    const submit = form.getByRole('button', { name: 'Record payment' });
    await expect(submit).toHaveAccessibleDescription(/self-approved/);
    await submit.click();
    await expect(page.getByRole('heading', { name: 'Nothing outstanding' })).toBeVisible();
    const { settlements, transactions } = await paymentState(pharmacy);
    expect(settlements).toEqual([
      expect.objectContaining({
        status: 'ACTIVE',
        amountMinor: bill.minor,
        createdByUserId: pharmacy.admin.id,
      }),
    ]);
    expect(transactions).toEqual([
      expect.objectContaining({
        id: settlements[0].transactionId,
        status: 'POSTED',
        amountMinor: bill.minor,
      }),
    ]);
    expect(await paymentApprovals(pharmacy)).toEqual([
      {
        actorId: pharmacy.admin.id,
        metadata: expect.objectContaining({
          selfApproved: true,
          approverId: pharmacy.admin.id,
          recordedBy: pharmacy.admin.id,
          amountMinor: bill.minor,
          branchId: pharmacy.north.id,
          reference: paymentReference,
        }),
      },
    ]);
  }
);
