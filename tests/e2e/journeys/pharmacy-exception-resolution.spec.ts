import { expect as playwrightExpect, test } from '@playwright/test';

import { chooseSelectField } from '../fixtures/select-field';
import { FIXTURE } from '../pharmacy-purchasing-fixture';
import { readReceiptState, seedJourney } from './pharmacy-journey-15.fixture';

const expect = playwrightExpect.configure({ timeout: 30_000 });

// Run after tests/e2e/pharmacy-purchasing-seed.ts using a disposable PH-PUR tenant.
// The existing Journey 15 helper checks for a local test database and a restricted role.
test('a settlement entered through the second label resolves only its own exception', async ({
  page,
  baseURL,
}) => {
  test.skip(
    process.env.PHARMACY_E2E !== '1' || process.env.PHARMACY_EXCEPTION_REPLAY !== '1',
    'Opt in to the exception replay on a disposable local purchasing seed.'
  );
  test.setTimeout(240_000);
  const origin = new URL(baseURL ?? '');
  expect(origin.origin).toBe(`http://${FIXTURE.organizationSlug}.localhost:${origin.port}`);
  const clerk = await seedJourney();
  const route = '/pharmacy/purchasing/receiving?branch=' + encodeURIComponent(clerk.branchId);
  const heading = 'How was this settled?';

  await test.step('Sign in as the new stock clerk', async () => {
    await page.goto('/login');
    await expect(page.locator('form[action="/login/submit"]')).toHaveAttribute(
      'data-hydrated',
      'true'
    );
    await page.getByLabel('Email', { exact: true }).fill(clerk.email);
    await page.getByLabel('Password', { exact: true }).fill(FIXTURE.receiver.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.waitForURL((url) => url.origin === origin.origin && url.pathname !== '/login');
  });

  await test.step('Post the same short and repriced delivery as Journey 15', async () => {
    await page.goto(route);
    await chooseSelectField(
      page.getByRole('combobox', { name: 'Purchase order', exact: true }),
      clerk.orderId
    );
    await page.getByRole('button', { name: 'Open order', exact: true }).click();
    const line = page.getByRole('group', { name: FIXTURE.medicine.productName, exact: true });
    await expect(line).toBeVisible();
    await page.getByLabel('Receipt reference', { exact: true }).fill(clerk.receiptReference);
    await page.getByLabel('Supplier invoice number', { exact: true }).fill(clerk.invoice);
    await page
      .getByLabel('Warranty / source evidence', { exact: true })
      .fill(FIXTURE.receipt.warrantyRef);
    await line.getByLabel('Batch number', { exact: true }).fill(clerk.batch);
    await line.getByLabel('Printed expiry', { exact: true }).fill(clerk.expiry);
    await line.getByLabel('Printed MRP (PKR)', { exact: true }).fill('320.00');
    await line
      .getByLabel('Packs received', { exact: true })
      .fill(String(FIXTURE.delivery.receivedPacks));
    await line.getByLabel('Invoiced price / pack (PKR)', { exact: true }).fill('248.50');
    await page.getByRole('button', { name: 'File receipt (draft)', exact: true }).click();
    await expect(
      page.getByRole('status').filter({ hasText: clerk.receiptReference })
    ).toContainText('drafted');
    await page.getByRole('link', { name: 'View saved record', exact: true }).click();
    await page.getByRole('button', { name: 'Post into stock', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Receipt posted' })).toContainText(
      '2 match exceptions'
    );
  });

  await page.goto(route);
  const rows = page
    .getByRole('listitem')
    .filter({ hasText: clerk.batch })
    .filter({ hasText: heading });
  await expect(rows).toHaveCount(2);
  const target = rows.nth(1);
  const kind = await target.getByText(/^(SHORTAGE|PRICE_CONFLICT)$/).innerText();
  const other = kind === 'SHORTAGE' ? 'PRICE_CONFLICT' : 'SHORTAGE';
  const note = `QA settlement for ${kind} only, receipt ${clerk.receiptReference}.`;
  await test.step('Click the second visible label, type a note and submit with Enter', async () => {
    await target.locator('label').filter({ hasText: heading }).click();
    // These checks stay soft so the test also shows which record the server updated.
    const intended = target.locator('input[name="resolutionNote"]');
    expect
      .soft(
        await intended.evaluate((input) => input === document.activeElement),
        'The clicked label must focus the input in the same row'
      )
      .toBe(true);
    await page.keyboard.type(note);
    expect.soft(await intended.inputValue(), 'Text must appear in the clicked row').toBe(note);
    await page.keyboard.press('Enter');
    await expect(page.getByRole('status').filter({ hasText: 'Exception resolved' })).toBeVisible();
  });
  const { exceptions } = await readReceiptState(clerk);
  expect
    .soft(exceptions)
    .toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind, status: 'RESOLVED' }),
        expect.objectContaining({ kind: other, status: 'OPEN' }),
      ])
    );
  await page.goto(route + '&exceptions=resolved');
  const saved = page.getByRole('listitem').filter({ hasText: note });
  await expect(saved).toHaveCount(1);
  await expect(saved.getByText(kind, { exact: true })).toBeVisible({ timeout: 5000 });
});
