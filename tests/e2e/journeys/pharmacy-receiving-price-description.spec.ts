import { expect as playwrightExpect, test } from '@playwright/test';

import { chooseSelectField } from '../fixtures/select-field';
import { FIXTURE } from '../pharmacy-purchasing-fixture';
import {
  readReceiptExceptions,
  readReceiptState,
  seedJourney,
} from './pharmacy-journey-15.fixture';

const expect = playwrightExpect.configure({ timeout: 30_000 });
const description = 'Ordered at PKR 250.00 per pack; invoiced at PKR 248.50.';
const savedNote = 'Manual price reference 25000 / 24850';

test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy seed and local app.');

for (const status of ['OPEN', 'RESOLVED'] as const) {
  test(`shows both price amounts in the ${status} queue and saved receipt`, async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(180_000);
    const origin = new URL(baseURL ?? '');
    expect(origin.origin).toBe(`http://${FIXTURE.organizationSlug}.localhost:${origin.port}`);
    const journey = await seedJourney();
    const route = '/pharmacy/purchasing/receiving?branch=' + encodeURIComponent(journey.branchId);

    await page.goto('/login?' + new URLSearchParams({ callbackUrl: route }));
    await expect(page.locator('form[action="/login/submit"]')).toHaveAttribute(
      'data-hydrated',
      'true'
    );
    await page.getByLabel('Email', { exact: true }).fill(journey.email);
    await page.getByLabel('Password', { exact: true }).fill(FIXTURE.receiver.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.waitForURL(new URL(route, origin).href);
    await chooseSelectField(
      page.getByRole('combobox', { name: 'Purchase order', exact: true }),
      journey.orderId
    );
    await page.getByRole('button', { name: 'Open order', exact: true }).click();
    const lot = page.getByRole('group', { name: FIXTURE.medicine.productName, exact: true });
    await expect(lot).toBeVisible();
    await page.getByLabel('Receipt reference', { exact: true }).fill(journey.receiptReference);
    await page.getByLabel('Supplier invoice number', { exact: true }).fill(journey.invoice);
    await page
      .getByLabel('Warranty / source evidence', { exact: true })
      .fill(FIXTURE.receipt.warrantyRef);
    await lot.getByLabel('Batch number', { exact: true }).fill(journey.batch);
    await lot
      .getByLabel('Expiry precision', { exact: true })
      .selectOption({ label: 'Exact day printed' });
    await lot.getByLabel('Printed expiry', { exact: true }).fill(journey.expiry);
    await lot.getByLabel('Printed MRP (PKR)', { exact: true }).fill('320.00');
    await lot
      .getByLabel('Packs received', { exact: true })
      .fill(String(FIXTURE.delivery.receivedPacks));
    await lot.getByLabel('Invoiced price / pack (PKR)', { exact: true }).fill('248.50');
    await page.getByRole('button', { name: 'File receipt (draft)', exact: true }).click();
    await expect(
      page.getByRole('status').filter({ hasText: journey.receiptReference })
    ).toContainText('drafted');
    await page.getByRole('link', { name: 'View saved record', exact: true }).click();
    await page.getByRole('button', { name: 'Post into stock', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Receipt posted' })).toContainText(
      '2 match exceptions'
    );
    const posted = await readReceiptState(journey);
    const receiptId = posted.receipts[0]!.id;
    expect(posted.exceptions).toContainEqual(
      expect.objectContaining({
        kind: 'PRICE_CONFLICT',
        expectedMinor: 25_000,
        observedMinor: 24_850,
      })
    );
    const priceRow = () =>
      page
        .getByRole('listitem')
        .filter({ hasText: journey.receiptReference })
        .filter({
          has: page.getByText('PRICE_CONFLICT', { exact: true }),
        });
    const receiptRoute = route + '&receipt=' + encodeURIComponent(receiptId);
    if (status === 'RESOLVED') {
      await page.goto(receiptRoute);
      const row = priceRow();
      await row.getByLabel('How was this settled?').fill(savedNote);
      await row.getByRole('button', { name: 'Resolve', exact: true }).click();
      await expect(
        page.getByRole('status').filter({ hasText: 'Exception resolved' })
      ).toBeVisible();
    }

    const beforeDisplay = await readReceiptState(journey);
    await page.goto(receiptRoute + '&exceptions=' + status.toLowerCase());
    const row = priceRow();
    await expect(row).toHaveCount(1);
    await expect(
      row.getByText('expected PKR 250.00, invoiced PKR 248.50', { exact: false })
    ).toBeVisible();
    if (status === 'RESOLVED') {
      await expect(row.getByText(savedNote, { exact: false })).toBeVisible();
      expect(await readReceiptExceptions(journey)).toContainEqual(
        expect.objectContaining({
          kind: 'PRICE_CONFLICT',
          status,
          resolutionNote: savedNote,
          resolvedByUserId: journey.clerkId,
        })
      );
    }
    const detail = page
      .getByRole('heading', { name: 'Exceptions raised by this receipt' })
      .locator('..');
    const detailRow = detail
      .getByRole('listitem')
      .filter({ hasText: `PRICE_CONFLICT · ${status}` });
    // One text assertion per surface, so a baseline failure shows both stored raw amounts.
    await expect.soft(row.locator('p').first()).toHaveText(description, { timeout: 5_000 });
    await expect
      .soft(detailRow)
      .toHaveText(`PRICE_CONFLICT · ${status} · ${description}`, { timeout: 5_000 });
    expect(await readReceiptState(journey)).toEqual(beforeDisplay);
    expect(beforeDisplay.lines).toEqual(posted.lines);
    expect(beforeDisplay.stock).toEqual(posted.stock);
    expect(beforeDisplay.movements).toEqual(posted.movements);
    expect(beforeDisplay.journal).toEqual(posted.journal);
  });
}
