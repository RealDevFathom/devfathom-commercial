import { expect, test, type Page } from '@playwright/test';

import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

// Use the existing disposable pharmacy seed and both Chromium projects from
// playwright.config.ts. Run with --workers=1 on the local seeded app because
// the two projects extend the same workspace, which must have two active branches.
// With PLAYWRIGHT_BASE_URL set to the loopback app, run:
// node --import tsx node_modules/@playwright/test/cli.js test tests/e2e/journeys/pharmacy-journey-3.spec.ts --workers=1
test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy counter seed.');
test.use({ reducedMotion: 'reduce', serviceWorkers: 'block' });

const state = expect.configure({ timeout: 15_000 });
const medicine = PHARMACY_E2E.medicines.otc;
const branchName = 'Pack-split Outlet E2E';
const firstUnits = 7;
const remainingUnits = 93;
const firstMinor = 1_750;
const remainingMinor = 23_250;
const price = (minor: number) => (minor / 100).toFixed(2);

async function searchMedicine(page: Page) {
  await page.getByLabel('Scan or search').fill(medicine.brandName);
  const results = page.getByRole('list', { name: 'Search results' });
  const row = results.getByRole('button', { name: new RegExp(`^${medicine.brandName}\\b`) });
  await state(row).toBeVisible();
  return { results, row };
}

async function stageMedicine(page: Page) {
  await page
    .getByRole('list', { name: 'Search results' })
    .getByRole('button', { name: `Quantity or batch first: ${medicine.brandName}` })
    .click();
  const next = page.getByRole('region', { name: 'Next line' });
  await state(next.getByText(medicine.name, { exact: false })).toBeVisible();
  return next;
}

async function addLoose(page: Page, units: number, minor: number) {
  const next = page.getByRole('region', { name: 'Next line' });
  const unit = next.getByRole('radio', { name: /^Tablet\b/ });
  await unit.click();
  await state(unit).toHaveAttribute('aria-checked', 'true');
  await next.getByRole('textbox', { name: 'Quantity', exact: true }).fill(String(units));
  await state(next.getByText(price(minor), { exact: true })).toBeVisible();
  await next.getByRole('button', { name: /^Add to cart/ }).click();
}

const cartAllocation = (page: Page) =>
  page
    .getByRole('table', { name: 'Cart lines' })
    .getByRole('row')
    .filter({ hasText: medicine.name })
    .getByRole('list', { name: `Batch allocation for ${medicine.name}` });

async function takeCash(page: Page, units: number, minor: number, refuseShortCash = false) {
  const allocation = cartAllocation(page);
  await state(allocation).toContainText(`${units} units`);
  await state(allocation).toContainText(`Batch ${medicine.batchNumber}`);

  const paymentAction =
    page.viewportSize()?.width === 375
      ? page.getByLabel('Phone payment', { exact: true })
      : page.getByRole('complementary', { name: 'Bill total', exact: true });
  await paymentAction.getByRole('button', { name: /^Take payment ·/ }).click();
  const payment = page.getByRole('dialog', { name: /^Take payment/ });
  const cash = payment.getByLabel('Cash received');
  const submit = payment.getByRole('button', { name: 'Take payment', exact: true });
  await state(cash).toHaveValue(price(minor));
  if (refuseShortCash) {
    await cash.fill(price(minor - 1));
    await state(payment.getByRole('alert')).toHaveText(
      'Cash received is less than the payment amount.'
    );
    await state(submit).toBeDisabled();
    await cash.fill(price(minor));
  }
  await submit.click();

  const preview = page.getByRole('dialog', { name: 'Receipt preview' });
  const receipt = preview.getByRole('region', { name: /^Receipt \d+ · Counter [A-Z0-9]{4}$/ });
  await state(receipt).toBeVisible();
  await state(preview.getByRole('heading', { name: 'Payment recorded' })).toBeVisible();
  await state(receipt).toContainText(branchName);
  await state(receipt).toContainText(medicine.name);
  await state(receipt).toContainText(medicine.batchNumber);
  await state(preview.getByText(`PKR ${price(minor)}`, { exact: true })).toBeVisible();
  await state(receipt.getByRole('listitem').filter({ hasText: medicine.name })).toContainText(
    `Tablets/units: ${units}`
  );
  const label = await receipt.getAttribute('aria-label');
  await preview.getByRole('button', { name: 'Close', exact: true }).click();
  await state(preview).toBeHidden();
  return Number(label!.match(/^Receipt (\d+)/)![1]);
}

for (const initiallySealed of [false, true]) {
  const pack = initiallySealed ? 'sealed' : 'already-open';
  test(`cashier sells loose tablets, then the remainder of the same ${pack} pack`, async ({
    page,
    context,
    baseURL,
    browserName,
    isMobile,
  }) => {
    test.skip(browserName !== 'chromium', 'This journey is a Chromium check.');
    test.setTimeout(120_000);
    const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
    if (!password) throw new Error('The synthetic pharmacy seed password is required.');

    // The fixture imports Prisma's generated ESM client. Load it only in the
    // opted-in disposable lane so ordinary Playwright discovery can skip this spec.
    const { assertStock, assertPaid, assertNoExtraSales, assertSealedRefusal, withPackBranch } =
      await import('./pharmacy-journey-3.fixture');
    await withPackBranch(
      baseURL,
      branchName,
      initiallySealed,
      async ({ db, branchId, lotId, origin }) => {
        await context.route('**/*', (route) =>
          new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
        );
        await page.setViewportSize(
          isMobile ? { width: 375, height: 812 } : { width: 1440, height: 900 }
        );
        await page.goto('/login');
        const loginPassword = page.locator('input[name="password"]');
        await state(async () => {
          if ((await loginPassword.getAttribute('type')) === 'password') {
            await page.getByRole('button', { name: 'Show password' }).click();
          }
          await state(loginPassword).toHaveAttribute('type', 'text', { timeout: 1000 });
        }).toPass();
        await page.getByLabel('Email').fill(PHARMACY_E2E.cashierEmail);
        await loginPassword.fill(password);
        await page.getByRole('button', { name: 'Sign in', exact: true }).click();
        await page.waitForURL(/\/(dashboard|pharmacy)(?:[/?]|$)/);
        await page.goto('/pharmacy/counter');
        await state(page.getByRole('heading', { name: 'Counter', level: 1 })).toBeVisible();

        const branch = page.getByLabel('Branch', { exact: true });
        await state(branch.locator('option')).toHaveText([PHARMACY_E2E.branchName, branchName]);
        await branch.selectOption({ label: branchName });
        await state(branch).toHaveValue(branchId);
        const openingCash = page.getByLabel('Opening cash', { exact: true });
        await state(openingCash).toBeEnabled();
        if ((await openingCash.getAttribute('readonly')) === null) await openingCash.fill('0');
        await state(openingCash).toHaveValue('0');
        await page.getByRole('button', { name: 'Open drawer', exact: true }).click();
        await state(
          page.getByRole('status').filter({ hasText: 'Cash drawer opened for this counter' })
        ).toBeVisible();

        const initial = await searchMedicine(page);
        await state(initial.row).toContainText('Stock: 1 box (100 tabs)');
        await stageMedicine(page);
        await test.step('Add seven loose tablets from the only pack', async () => {
          await addLoose(page, firstUnits, firstMinor);
          const allocation = cartAllocation(page);
          if (initiallySealed) {
            const arrangementRefusal = page.getByRole('alert').filter({
              hasText:
                'This quantity does not match how the batch sits on the shelf. Sell the open loose units first, or break a pack in Inventory before selling strips or loose units.',
            });
            await state(allocation.or(arrangementRefusal)).toBeVisible();
            if (await arrangementRefusal.isVisible()) {
              await assertStock(db, branchId, lotId, medicine.unitsPerPack, 1);
              await assertSealedRefusal(db, branchId);
              // Develop requires Inventory to break this sealed pack first.
              // Only the confirmed arrangement refusal is expected here. Remove
              // the annotation when the Counter auto-opening lands in PR #2392.
              test.fail(true, 'Counter cannot add loose tablets from sealed stock (PR #2392).');
              expect(
                await allocation.isVisible(),
                'Counter should add seven tablets from the sealed pack'
              ).toBe(true);
            }
          }
          await state(allocation).toContainText('7 units');
        });
        const first = await takeCash(page, firstUnits, firstMinor, true);
        await assertStock(db, branchId, lotId, remainingUnits);
        await assertPaid(db, branchId, lotId, first, firstUnits, firstMinor);

        const remainder = await searchMedicine(page);
        await state(remainder.row).toContainText('Stock: 9 strips + 3 tabs (93 tabs)');
        const next = await stageMedicine(page);
        await next.getByRole('radio', { name: /^Box of 100\b/ }).click();
        await state(
          next.getByText('Not enough stock for this quantity. Reduce it or record the shortage.')
        ).toBeVisible();
        await state(next.getByRole('button', { name: /^Add to cart/ })).toBeDisabled();
        await assertNoExtraSales(db, branchId, 1);

        await addLoose(page, remainingUnits, remainingMinor);
        const second = await takeCash(page, remainingUnits, remainingMinor);
        expect(second).not.toBe(first);
        await assertStock(db, branchId, lotId, 0);
        await assertPaid(db, branchId, lotId, second, remainingUnits, remainingMinor);

        const empty = await searchMedicine(page);
        await state(empty.row).toContainText('Stock: 0 tabs');
        await state(empty.row.getByText('Out of stock', { exact: true })).toBeVisible();
        await state(
          empty.results.getByText(
            'Also in stock at ' +
              PHARMACY_E2E.branchName +
              '. The customer buys and collects it at that branch.'
          )
        ).toBeVisible();
        await empty.row.click();
        const refused = page.getByRole('region', { name: 'Next line' });
        await state(
          refused.getByText(
            'Out of stock at this branch. Receive stock or record it as a shortage.'
          )
        ).toBeVisible();
        await state(refused.getByRole('button', { name: /^Add to cart/ })).toBeDisabled();
        await assertNoExtraSales(db, branchId, 2);
      }
    );
  });
}
