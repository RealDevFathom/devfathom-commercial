import { expect as playwrightExpect, test } from '@playwright/test';

import { chooseSelectField } from '../fixtures/select-field';
import { FIXTURE } from '../pharmacy-purchasing-fixture';
import {
  clerkName,
  readPostAudit,
  readReceiptState,
  secondBranch,
  seedJourney,
} from './pharmacy-journey-15.fixture';

test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy seed and local app.');

const receiving = '/pharmacy/purchasing/receiving';
// Match the purchasing suite's assertion budget for streamed server navigations.
const expect = playwrightExpect.configure({ timeout: 30_000 });

// Use the standard Chromium projects with PLAYWRIGHT_BASE_URL set to the
// local PH-PUR tenant host, and run the existing pharmacy-purchasing seed first.
test('Journey 15: a stock clerk posts a short delivery and the order remains open', async ({
  page,
  baseURL,
  browserName,
  isMobile,
}) => {
  test.setTimeout(120_000);
  expect(browserName).toBe('chromium');
  const url = new URL(baseURL ?? '');
  expect(url.origin).toBe(`http://${FIXTURE.organizationSlug}.localhost:${url.port}`);

  await page.setViewportSize(isMobile ? { width: 375, height: 812 } : { width: 1440, height: 900 });
  const journey = await seedJourney();
  const ordered = FIXTURE.purchaseOrder.orderedPacks * FIXTURE.purchaseOrder.unitsPerPack;
  const received = FIXTURE.delivery.receivedPacks * FIXTURE.purchaseOrder.unitsPerPack;
  const outstanding = ordered - received;
  const draftButton = page.getByRole('button', { name: 'File receipt (draft)', exact: true });
  const capture = page.getByRole('group', { name: FIXTURE.medicine.productName, exact: true });

  await test.step('Sign in as the assigned stock clerk and choose the receiving branch', async () => {
    await page.goto('/login');
    const password = page.getByLabel('Password', { exact: true });
    // A successful visibility toggle proves the client form has hydrated.
    await expect
      .poll(async () => {
        if ((await password.getAttribute('type')) === 'password') {
          await page.getByRole('button', { name: 'Show password' }).click();
        }
        return password.getAttribute('type');
      })
      .toBe('text');
    await page.getByLabel('Email', { exact: true }).fill(journey.email);
    await password.fill(FIXTURE.receiver.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.waitForURL(
      (destination) => destination.origin === url.origin && destination.pathname !== '/login'
    );

    await page.goto(receiving);
    await expect(page.getByRole('heading', { level: 1, name: 'Goods in' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Choose a branch' })).toBeVisible();
    await expect(page.getByRole('link', { name: new RegExp(secondBranch.name) })).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Purchase order' })).toHaveCount(0);
    await page.getByRole('link', { name: new RegExp(FIXTURE.branch.name) }).click();
    await expect(page).toHaveURL(new RegExp(`branch=${journey.branchId}`));
    await expect(
      page.getByText(`Receiving into ${FIXTURE.branch.name}.`, { exact: true })
    ).toBeVisible();
  });

  const order = page.getByRole('combobox', { name: 'Purchase order' });
  const openOrder = async () => {
    await chooseSelectField(order, {
      label: `${journey.orderReference} — ${FIXTURE.supplier.name} (1 lines)`,
    });
    await page.getByRole('button', { name: 'Open order', exact: true }).click();
    await expect(capture).toBeVisible();
  };

  await test.step('Read the amount outstanding and enter what arrived at the bench', async () => {
    await openOrder();
    await expect(
      capture.getByText(`1 pack = ${FIXTURE.purchaseOrder.unitsPerPack} units`)
    ).toBeVisible();
    await expect(capture.getByText(new RegExp(`outstanding ${ordered} units`))).toBeVisible();
    await expect(draftButton).toBeEnabled();
    await page.getByLabel('Receipt reference', { exact: true }).fill(journey.receiptReference);
    await page.getByLabel('Supplier invoice number', { exact: true }).fill(journey.invoice);
    await page
      .getByLabel('Warranty / source evidence', { exact: true })
      .fill(FIXTURE.receipt.warrantyRef);
    await capture.getByLabel('Printed MRP (PKR)', { exact: true }).fill('320.00');
    await capture
      .getByLabel('Packs received', { exact: true })
      .fill(String(FIXTURE.delivery.receivedPacks));
    await capture.getByLabel('Invoiced price / pack (PKR)', { exact: true }).fill('248.50');
    await capture.getByLabel('Expiry precision', { exact: true }).selectOption({
      label: 'Exact day printed',
    });
    await capture.getByLabel('Receive into', { exact: true }).selectOption({
      label: `${FIXTURE.shelf.name} (STORE)`,
    });
  });

  const unpostedState = {
    stock: [],
    movements: [],
    journal: [],
    exceptions: [],
    order: [{ status: 'SENT' }],
  };

  await test.step('Refuse unidentified and expired stock without filing or posting', async () => {
    await draftButton.click();
    await expect(
      page.getByRole('alert').filter({ hasText: 'Enter a batch number on at least one line' })
    ).toBeVisible();
    expect(await readReceiptState(journey)).toMatchObject({
      ...unpostedState,
      receipts: [],
      lines: [],
    });

    await capture.getByLabel('Batch number', { exact: true }).fill(journey.batch);
    await capture.getByLabel('Printed expiry', { exact: true }).fill('2000-01-01');
    await draftButton.click();
    await expect(
      page.getByRole('alert').filter({
        hasText:
          'This pack is already expired. Reject the units into quarantine, or do not receive it.',
      })
    ).toBeVisible();
    expect(await readReceiptState(journey)).toMatchObject({
      ...unpostedState,
      receipts: [],
      lines: [],
    });
  });

  await test.step('File the corrected delivery as a draft without adding stock', async () => {
    await capture.getByLabel('Printed expiry', { exact: true }).fill(journey.expiry);
    await draftButton.click();
    await expect(
      page.getByRole('status').filter({ hasText: `Receipt ${journey.receiptReference} drafted` })
    ).toContainText('Nothing is in stock until you post it');
    await page.getByRole('link', { name: 'View saved record', exact: true }).click();
    await expect(
      page.getByRole('heading', { level: 2, name: journey.receiptReference })
    ).toBeVisible();
    expect(await readReceiptState(journey)).toMatchObject({
      ...unpostedState,
      receipts: [{ status: 'DRAFT', branchId: journey.branchId, purchaseOrderId: journey.orderId }],
    });
  });

  await test.step('Post the receipt and see the batch, expiry, cost and shortage', async () => {
    await page.getByRole('button', { name: 'Post into stock', exact: true }).click();
    await expect(
      page.getByRole('status').filter({ hasText: 'Receipt posted with 2 match exceptions.' })
    ).toBeVisible();
    await page.getByRole('link', { name: 'View saved record', exact: true }).click();
    await expect(
      page.getByRole('heading', { level: 2, name: journey.receiptReference })
    ).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Stock produced' })).toBeVisible();
    const batch = page
      .getByRole('listitem')
      .filter({ hasText: `Batch ${journey.batch} · expires` });
    const formattedExpiry = new Intl.DateTimeFormat('en-PK', {
      dateStyle: 'medium',
      timeZone: 'UTC',
    }).format(new Date(journey.expiry));
    await expect(batch).toContainText(`expires ${formattedExpiry} (day precision)`);
    await expect(batch).toContainText('MRP PKR 320.00');
    await expect(batch).toContainText('PKR 24.85 / unit landed');
    await expect(batch).toContainText(`Accepted ${received} units into ${FIXTURE.shelf.name}`);
    const shortage = page
      .getByRole('listitem')
      .filter({ hasText: `batch ${journey.batch}` })
      .filter({ hasText: 'SHORTAGE' });
    // This queue is branch-wide, including receipts from other browser runs.
    await expect(
      page.getByRole('heading', { name: /^Match exceptions — open \([1-9]\d*\)$/ })
    ).toBeVisible();
    await expect(shortage).toContainText(`expected ${ordered} units, observed ${received}`);
    await expect(
      page
        .getByRole('listitem')
        .filter({ hasText: `batch ${journey.batch}` })
        .filter({ hasText: 'PRICE_CONFLICT' })
    ).toContainText('expected PKR 250.00, invoiced PKR 248.50');
  });

  await test.step('Verify the order is still receivable and offers only the remaining packs', async () => {
    await openOrder();
    await expect(
      capture.getByText(
        new RegExp(`already received ${received} units · outstanding ${outstanding} units`)
      )
    ).toBeVisible();
    await expect(capture.getByLabel('Packs received', { exact: true })).toHaveValue(
      String(FIXTURE.purchaseOrder.orderedPacks - FIXTURE.delivery.receivedPacks)
    );
  });

  await test.step('Reconcile the receipt, inventory, accrual and operator audit row', async () => {
    const state = await readReceiptState(journey);
    expect(state.order).toEqual([{ status: 'RECEIVING' }]);
    expect(state.receipts).toEqual([
      {
        id: expect.any(String),
        branchId: journey.branchId,
        purchaseOrderId: journey.orderId,
        status: 'POSTED',
        supplierInvoiceRef: journey.invoice,
        receivedByUserId: journey.clerkId,
      },
    ]);
    expect(state.lines).toEqual([
      {
        purchaseOrderLineId: journey.orderLineId,
        batchNumber: journey.batch,
        printedExpiry: journey.expiry,
        expiryPrecision: 'DAY',
        invoicedPricePerPackMinor: 24_850,
        unitCostMinor: 2_485,
        printedMrpMinor: 32_000,
        receivedPacks: FIXTURE.delivery.receivedPacks,
        receivedCanonicalUnits: received,
        acceptedCanonicalUnits: received,
        rejectedCanonicalUnits: 0,
      },
    ]);
    expect(state.stock).toEqual([
      {
        branchId: journey.branchId,
        batchNumber: journey.batch,
        receivedExpiresAt: journey.expiry,
        receivedExpiryPrecision: 'DAY',
        unitCostMinor: 2_485,
        stockLocationId: journey.shelfId,
        disposition: 'AVAILABLE',
        onHandUnits: received,
        sealedPacks: FIXTURE.delivery.receivedPacks,
        looseUnits: 0,
      },
    ]);
    expect(state.movements).toEqual([
      {
        branchId: journey.branchId,
        stockLocationId: journey.shelfId,
        kind: 'RECEIPT',
        disposition: 'AVAILABLE',
        quantityUnits: received,
        actorId: journey.clerkId,
      },
    ]);
    const entryId: unknown = state.journal[0]?.entryId;
    const posting = {
      entryId,
      amountMinor: 173_950,
      branchId: journey.branchId,
      currency: 'PKR',
      actorId: journey.clerkId,
    };
    expect(state.journal).toHaveLength(2);
    expect(entryId).toEqual(expect.any(String));
    expect(state.journal).toEqual(
      expect.arrayContaining([
        { ...posting, accountCode: 'INVENTORY', side: 'DEBIT' },
        { ...posting, accountCode: 'GOODS_RECEIVED_ACCRUAL', side: 'CREDIT' },
      ])
    );
    expect(state.exceptions).toHaveLength(2);
    expect(state.exceptions).toEqual(
      expect.arrayContaining([
        {
          branchId: journey.branchId,
          kind: 'SHORTAGE',
          status: 'OPEN',
          expectedUnits: ordered,
          observedUnits: received,
          expectedMinor: null,
          observedMinor: null,
        },
        {
          branchId: journey.branchId,
          kind: 'PRICE_CONFLICT',
          status: 'OPEN',
          expectedUnits: null,
          observedUnits: null,
          expectedMinor: 25_000,
          observedMinor: 24_850,
        },
      ])
    );
    // The audit channel commits after the purchasing transaction.
    await expect
      .poll(() => readPostAudit(journey, state.receipts[0]!.id))
      .toEqual([
        {
          actorId: journey.clerkId,
          actorName: clerkName,
          actorType: 'USER',
          actorRole: 'EMPLOYEE',
          source: 'TRPC',
          action: 'postGoodsReceipt',
          outcome: 'SUCCESS',
          branchId: journey.branchId,
        },
      ]);
  });
});
