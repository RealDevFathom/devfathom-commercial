import { expect as playwrightExpect, test } from '@playwright/test';

import { chooseSelectField } from '../fixtures/select-field';
import { FIXTURE } from '../pharmacy-purchasing-fixture';
import {
  readReceiptExceptions,
  readReceiptState,
  seedJourney,
} from './pharmacy-journey-15.fixture';

const expect = playwrightExpect.configure({ timeout: 30_000 });
const settlementLabel = 'How was this settled?';

test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy seed and local app.');

for (const [firstKind, secondKind] of [
  ['SHORTAGE', 'PRICE_CONFLICT'],
  ['PRICE_CONFLICT', 'SHORTAGE'],
] as const) {
  test(`keyboard settlement targets its own exception (${firstKind} before ${secondKind})`, async ({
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
    const product = FIXTURE.medicine.productName;
    const firstLot = page.getByRole('group', { name: product, exact: true });
    await expect(firstLot).toBeVisible();
    await page.getByLabel('Receipt reference', { exact: true }).fill(journey.receiptReference);
    await page.getByLabel('Supplier invoice number', { exact: true }).fill(journey.invoice);
    await page
      .getByLabel('Warranty / source evidence', { exact: true })
      .fill(FIXTURE.receipt.warrantyRef);

    // A split receipt emits its shortage on the last lot. Reprice either lot
    // to get both orders from the actual posting flow without editing saved exceptions.
    await page.getByText(`Another batch or expiry of ${product} arrived`, { exact: true }).click();
    const secondLot = page.getByRole('group', { name: `${product} — lot 2`, exact: true });
    for (const [index, lot] of [firstLot, secondLot].entries()) {
      await lot.getByLabel('Batch number', { exact: true }).fill(`${journey.batch}-${index + 1}`);
      await lot
        .getByLabel('Expiry precision', { exact: true })
        .selectOption({ label: 'Exact day printed' });
      await lot.getByLabel('Printed expiry', { exact: true }).fill(journey.expiry);
      await lot.getByLabel('Printed MRP (PKR)', { exact: true }).fill('320.00');
      await lot
        .getByLabel('Packs received', { exact: true })
        .fill(String(index === 0 ? 4 : FIXTURE.delivery.receivedPacks - 4));
      const repriced = index === (firstKind === 'PRICE_CONFLICT' ? 0 : 1);
      await lot
        .getByLabel('Invoiced price / pack (PKR)', { exact: true })
        .fill(repriced ? '248.50' : '250.00');
    }
    await page.getByRole('button', { name: 'File receipt (draft)', exact: true }).click();
    await expect(
      page.getByRole('status').filter({ hasText: journey.receiptReference })
    ).toContainText('drafted');
    await page.getByRole('link', { name: 'View saved record', exact: true }).click();
    await page.getByRole('button', { name: 'Post into stock', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Receipt posted' })).toContainText(
      '2 match exceptions'
    );
    const before = await readReceiptState(journey);
    expect(before.stock).toHaveLength(2);
    const [first, second] = await readReceiptExceptions(journey);
    expect(first).toMatchObject({ kind: firstKind, status: 'OPEN', resolutionNote: null });
    expect(second).toMatchObject({ kind: secondKind, status: 'OPEN', resolutionNote: null });
    expect(first!.id).not.toBe(second!.id);

    await page.goto(route);
    const rows = page
      .getByRole('listitem')
      .filter({ hasText: journey.receiptReference })
      .filter({ hasText: settlementLabel });
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0).getByText(firstKind, { exact: true })).toBeVisible();
    await expect(rows.nth(1).getByText(secondKind, { exact: true })).toBeVisible();
    const target = rows.nth(1);
    const original = rows.nth(0).getByRole('textbox', { name: settlementLabel });
    const input = target.getByRole('textbox', { name: settlementLabel });
    await target.locator('label').filter({ hasText: settlementLabel }).click();
    await expect(input).toBeFocused();
    await expect(input).toHaveAccessibleDescription(
      'Recorded with your name. The recorded quantities never change.'
    );

    await page.keyboard.press('Enter');
    const errorMessage = `${settlementLabel} is required.`;
    await expect(target.getByRole('alert')).toHaveText(errorMessage);
    await expect(input).toBeFocused();
    await expect(input).toHaveAccessibleDescription(new RegExp('is required\\.$'));
    await expect(original).toHaveAttribute('aria-invalid', 'false');
    await expect(rows.nth(0).getByRole('alert')).toHaveCount(0);

    // Whitespace satisfies HTML required but not the server's trimmed note rule.
    await page.keyboard.type(' ');
    await page.keyboard.press('Enter');
    await expect(target.getByRole('alert')).toHaveText(/^Resolution note:/);
    await expect(input).toBeFocused();
    await expect(input).toHaveAccessibleDescription(/Resolution note:/);
    await expect(original).toHaveAttribute('aria-invalid', 'false');
    await expect(rows.nth(0).getByRole('alert')).toHaveCount(0);
    expect(await readReceiptExceptions(journey)).toEqual([first, second]);

    const note = `Synthetic settlement for ${secondKind} on ${journey.receiptReference}.`;
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type(note);
    await expect(input).toHaveValue(note);
    await expect(original).toHaveValue('');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('status').filter({ hasText: 'Exception resolved' })).toBeVisible();
    expect(await readReceiptExceptions(journey)).toEqual([
      first,
      { ...second, status: 'RESOLVED', resolutionNote: note, resolvedByUserId: journey.clerkId },
    ]);
    const after = await readReceiptState(journey);
    expect(after.lines).toEqual(before.lines);
    expect(after.stock).toEqual(before.stock);
    expect(after.movements).toEqual(before.movements);
    expect(after.journal).toEqual(before.journal);

    await page.goto(route + '&exceptions=resolved');
    const saved = page.getByRole('listitem').filter({ hasText: note });
    await expect(saved.getByText(secondKind, { exact: true })).toBeVisible();
    await expect(saved.getByText(firstKind, { exact: true })).toHaveCount(0);
  });
}
