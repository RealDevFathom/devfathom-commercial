import { expect as playwrightExpect, test, type Page } from '@playwright/test';

import { chooseSelectField } from '../fixtures/select-field';
import { PHARMACY_E2E as pharmacy } from '../pharmacy-counter-fixture';
import {
  openJourney9,
  otherBranchId,
  syntheticPrescriptionImage,
} from './pharmacy-journey-9-fixture';

test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy seed and local app.');

// Run on the seeded local pharmacy app and its loopback upload fixture:
// bunx playwright test tests/e2e/journeys/pharmacy-journey-9.spec.ts --project=chromium-desktop --workers=1
const rx = pharmacy.medicines.rx;
const soldUnits = 2;
const prescribedUnits = 6;
const unitMinor = rx.printedMrpMinor / rx.unitsPerPack;
const totalMinor = soldUnits * unitMinor;
const cash = (totalMinor / 100).toFixed(2);
const prescriber = 'Dr Imran Shah E2E';
const expect = playwrightExpect.configure({ timeout: 15_000 });
const paySheet = (page: Page) => page.getByRole('dialog', { name: /^Take payment/ });
const checks = (page: Page) =>
  page.getByRole('dialog', { name: 'Patient, prescription and checks' });

async function signIn(page: Page, email: string, destination: string) {
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!password) throw new Error('The synthetic pharmacy seed password is required.');
  await page.goto(`/login?callbackUrl=${encodeURIComponent(destination)}`);
  // The reveal control verifies React owns the form before submitting it.
  const passwordField = page.locator('input[name="password"]');
  await expect(async () => {
    if ((await passwordField.getAttribute('type')) === 'password')
      await page.getByRole('button', { name: 'Show password' }).click();
    await expect(passwordField).toHaveAttribute('type', 'text', { timeout: 750 });
  }).toPass({ timeout: 20_000 });
  await page.getByLabel('Email').fill(email);
  await passwordField.fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();

  const chooser = page.getByRole('button', { name: /Fathom Pharmacy E2E/ });
  await expect
    .poll(() => new URL(page.url()).pathname === destination || chooser.isVisible(), {
      timeout: 45_000,
    })
    .toBe(true);
  if (await chooser.isVisible()) await chooser.click();
  await expect(page).toHaveURL(destination, { timeout: 45_000 });
}

async function capturePrescription(page: Page, patientName: string, directions: string) {
  await expect(page.getByRole('heading', { name: 'Prescriptions', exact: true })).toBeVisible();
  const form = page.getByRole('form', { name: 'Capture prescription' });
  // The page heading also renders while the protected workspace query is loading.
  await expect(form).toBeVisible({ timeout: 45_000 });
  const save = form.getByRole('button', { name: 'Capture prescription', exact: true });
  await expect(save).toBeDisabled();
  await expect(form.getByText('Before you can capture this prescription:')).toBeVisible();
  await chooseSelectField(form.getByRole('combobox', { name: 'Patient', exact: true }), {
    label: patientName,
  });
  await chooseSelectField(form.getByRole('combobox', { name: 'Prescriber', exact: true }), {
    label: `${prescriber} · PMC-E2E-1`,
  });
  await form.getByLabel('Prescription image').setInputFiles(syntheticPrescriptionImage);
  const validFrom = await form.getByLabel('Valid from', { exact: true }).inputValue();
  const expires = new Date(`${validFrom}T00:00:00.000Z`);
  expires.setUTCDate(expires.getUTCDate() + 14);
  await form.getByLabel('Valid until', { exact: true }).fill(expires.toISOString().slice(0, 10));
  await form.getByRole('searchbox', { name: 'Search medicine names' }).fill(rx.name);
  await chooseSelectField(form.getByRole('combobox', { name: 'Medicine', exact: true }), {
    label: rx.name,
  });
  await chooseSelectField(form.getByRole('combobox', { name: 'Medicine form', exact: true }), {
    label: rx.presentation,
  });
  await form.getByLabel('Prescribed quantity (units)').fill(String(prescribedUnits));
  await form.getByLabel('Directions', { exact: true }).fill(directions);
  await save.click();
  await expect(
    form.getByRole('status').filter({ hasText: 'Prescription captured.' })
  ).toBeVisible();
  const row = page
    .getByRole('region', { name: 'Captured prescriptions' })
    .getByRole('row')
    .filter({ hasText: patientName });
  await expect(row).toContainText(prescriber);
  await expect(row).toContainText(rx.name);
  await expect(row.getByRole('cell', { name: String(prescribedUnits), exact: true })).toBeVisible();
}

async function linkPatient(page: Page, patientName: string, status: string) {
  await page.getByRole('button', { name: /^Patient \+ prescription ·/ }).click();
  const panel = checks(page);
  await panel.getByLabel('Find patient').fill(patientName);
  await panel.getByRole('button', { name: 'Search', exact: true }).click();
  await panel.getByRole('button', { name: patientName, exact: true }).click();
  await expect(panel.getByText('Dispensing consent', { exact: true })).toBeVisible();
  const line = panel
    .getByRole('listitem')
    .filter({
      has: page.getByText(rx.name, { exact: true }),
      hasNot: page.getByRole('list'),
    })
    .filter({ hasText: `${prescribedUnits} of ${prescribedUnits} units left` });
  await expect(line.getByText(status, { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(panel).toBeHidden();
}

async function putPrescriptionOnBill(page: Page) {
  await page.getByLabel('Scan or search').fill(rx.name);
  const results = page.getByRole('list', { name: 'Search results' });
  await expect(results.getByRole('button').filter({ hasText: rx.name })).toContainText(
    'Prescription only'
  );
  await results.getByRole('button', { name: /^Quantity or batch first: Fathomcillin/ }).click();
  const nextLine = page.getByRole('region', { name: 'Next line' });
  await nextLine.getByRole('radio', { name: /^Capsule\b/i }).click();
  await nextLine.getByLabel('Quantity', { exact: true }).fill(String(soldUnits));
  await nextLine.getByRole('button', { name: /^Add to cart/ }).click();
  const cart = page.getByRole('table', { name: 'Cart lines' });
  const cartLine = cart.getByRole('row').filter({
    has: page.getByRole('rowheader', { name: /^Fathomcillin E2E/ }),
  });
  await expect(cartLine).toContainText(`${soldUnits} units`);
}

async function selectReview(page: Page, patientName: string, directions: string) {
  await expect(page.getByRole('heading', { name: 'Pharmacist queue', exact: true })).toBeVisible();
  await page.getByRole('button', { name: new RegExp(`${rx.name}.*${patientName}`) }).click();
  await expect(page.getByText(directions, { exact: true })).toBeVisible();
}

// The corpus is shared by both viewports. Run sequentially, but report both
// viewports even if one fails.
test.describe.configure({ mode: 'default' });
test.use({ browserName: 'chromium' });

for (const [width, height, isMobile] of [
  [1440, 900, false],
  [375, 812, true],
] as const) {
  const viewport = { width, height };
  test.describe(`Chromium ${width}×${height}`, () => {
    test.use({ viewport, isMobile, hasTouch: isMobile });

    test('a pharmacist captures and dispenses after independent sign-off', async ({
      page,
      browser,
      context,
      baseURL,
    }) => {
      test.setTimeout(150_000);
      const fixture = await openJourney9(baseURL);
      const { patientId, patientName, directions, tenant, readStock } = fixture;
      const { organizationId, branchId, pharmacistId, pharmacistEmail, prescriberId, sop } =
        pharmacy;
      try {
        const stockBefore = await readStock();
        expect(stockBefore[branchId]).toBeGreaterThanOrEqual(soldUnits);
        expect(stockBefore[otherBranchId]).toBe(rx.unitsPerPack);
        await signIn(page, pharmacistEmail, '/pharmacy/prescriptions');
        await test.step('Capture the paper prescription and confirm the register', async () => {
          await capturePrescription(page, patientName, directions);
        });
        const captured = await tenant((tx) =>
          tx.prescription.findMany({
            where: { organizationId, patientId },
            include: { lines: true },
          })
        );
        expect(captured).toHaveLength(1);
        expect(captured[0]).toMatchObject({
          prescriberId,
          capturedByUserId: pharmacistId,
          sourceKind: 'PAPER_IMAGE',
          sourceFileRef: expect.stringMatching(/^\/api\/pharmacy\/prescription-files\?/),
          lines: [
            {
              medicineId: rx.id,
              presentationId: rx.presentationId,
              authorizedCanonicalUnits: prescribedUnits,
              directions,
            },
          ],
        });
        const prescriptionLineId = captured[0]!.lines[0]!.id;
        await page.goto('/pharmacy/counter');
        await expect(
          page.getByRole('heading', { name: 'Counter', exact: true, level: 1 })
        ).toBeVisible();
        const branch = page.getByLabel('Branch', { exact: true });
        await expect(branch).toHaveValue(branchId);
        await expect(branch.locator('option')).toHaveText([pharmacy.branchName]);
        const openingCash = page.getByLabel('Opening cash', { exact: true });
        await openingCash.fill('0');
        await expect(openingCash).toHaveValue('0');
        await page.getByRole('button', { name: 'Open cash drawer', exact: true }).click();
        await expect(
          page.getByRole('status').filter({ hasText: 'Cash drawer opened for this counter.' })
        ).toBeVisible();
        await linkPatient(page, patientName, 'Awaiting pharmacist');
        await putPrescriptionOnBill(page);

        const sale = await tenant(async (tx) => {
          const lines = await tx.pharmacySaleLine.findMany({
            where: { organizationId, prescriptionLineId },
          });
          expect(lines).toHaveLength(1);
          expect(lines[0]).toMatchObject({
            branchId,
            medicineId: rx.id,
            prescriptionPatientId: patientId,
            canonicalUnits: soldUnits,
            unitPriceMinor: unitMinor,
            grossMinor: totalMinor,
          });
          const { id: lineId, saleId } = lines[0]!;
          const review = await tx.pharmacyPharmacistReviewItem.findFirstOrThrow({
            where: { organizationId, prescriptionLineId, saleLineId: lineId },
          });
          expect(review.requestedByUserId).toBe(pharmacistId);
          return { saleId, lineId, reviewId: review.id };
        });
        const readOutcome = () =>
          tenant(async (tx) => ({
            sale: await tx.pharmacySale.findFirstOrThrow({
              where: { organizationId, id: sale.saleId },
              select: {
                branchId: true,
                status: true,
                receiptNumber: true,
                completedAt: true,
                createdByUserId: true,
              },
            }),
            tenders: await tx.pharmacyTender.findMany({
              where: { organizationId, saleId: sale.saleId },
            }),
            fills: await tx.prescriptionFill.findMany({
              where: { organizationId, prescriptionLineId },
            }),
            signatures: await tx.pharmacyPharmacistReviewDecision.findMany({
              where: { organizationId, reviewItemId: sale.reviewId, kind: 'SIGN' },
            }),
          }));
        const afterAllocation = { ...stockBefore, [branchId]: stockBefore[branchId]! - soldUnits };
        // Develop posts the allocation when the item is rung up. Refusals and settlement
        // must not debit available stock a second time or touch the other branch.
        expect(await readStock()).toEqual(afterAllocation);
        const expectUnpaid = async () => {
          expect(await readOutcome()).toMatchObject({
            sale: { branchId, status: 'OPEN', receiptNumber: null, completedAt: null },
            tenders: [],
            fills: [],
            signatures: [],
          });
          expect(await readStock()).toEqual(afterAllocation);
        };
        const takePayment = () =>
          (isMobile
            ? page.locator('[aria-label="Phone payment"]')
            : page.getByRole('complementary', { name: 'Bill total' })
          ).getByRole('button', { name: /^Take payment/ });

        await test.step('Refusal 1 — the unsigned line locks payment, including the tender shortcut', async () => {
          await expect(takePayment()).toBeDisabled();
          await page.keyboard.press('F9');
          const payment = paySheet(page);
          await expect(payment.getByRole('alert')).toContainText('unresolved safety block');
          await expect(
            payment.getByRole('button', { name: 'Take payment', exact: true })
          ).toBeDisabled();
          await expectUnpaid();
          await payment.getByRole('button', { name: 'Back to bill' }).click();
          await expect(payment).toBeHidden();
        });

        await test.step('Refusal 2 — the dispensing pharmacist cannot sign their own queue item', async () => {
          const ownQueue = await context.newPage();
          try {
            await ownQueue.goto('/pharmacy/pharmacist-queue');
            await selectReview(ownQueue, patientName, directions);
            await expect(ownQueue.getByRole('note')).toContainText(
              'You requested this check and cannot approve or sign it here.'
            );
            await expect(ownQueue.getByRole('button', { name: 'Sign', exact: true })).toHaveCount(
              0
            );
            await expectUnpaid();
          } finally {
            await ownQueue.close();
          }
        });

        await test.step('An independent pharmacist verifies and signs the release', async () => {
          const reviewer = await browser.newContext({
            baseURL,
            viewport,
            isMobile,
            hasTouch: isMobile,
          });
          try {
            const reviewPage = await reviewer.newPage();
            await signIn(reviewPage, sop.pharmacistEmail, '/pharmacy/pharmacist-queue');
            await selectReview(reviewPage, patientName, directions);
            const history = reviewPage.getByRole('list', { name: 'Decision history' });
            await reviewPage.getByRole('button', { name: 'Verify', exact: true }).click();
            await reviewPage.getByRole('button', { name: 'Confirm verify', exact: true }).click();
            await expect(history).toContainText('VERIFY');
            await reviewPage.getByRole('button', { name: 'Sign', exact: true }).click();
            await reviewPage.getByRole('button', { name: 'Confirm sign', exact: true }).click();
            await expect(history.getByText('Signed release', { exact: true })).toBeVisible();
            await reviewPage.reload();
            await selectReview(reviewPage, patientName, directions);
            const waiting = reviewPage.getByRole('list', { name: 'Waiting' });
            const reviewed = reviewPage.getByRole('list', { name: 'Review history' });
            await expect(waiting).not.toContainText(patientName);
            const signed = reviewed.getByRole('button', { name: new RegExp(patientName) });
            await expect(signed).toContainText('signed');
            await expect(signed).toContainText('Open bill');
            await expect(reviewPage.getByRole('button', { name: /^(Sign|Refuse)$/ })).toHaveCount(
              0
            );
            await expect(
              reviewPage.getByRole('button', { name: 'Add a clinical update' })
            ).toBeVisible();
          } finally {
            await reviewer.close();
          }
        });

        await test.step('Resume the released bill, take cash, and see its receipt', async () => {
          // The independent sign-off happened in another session. Reopen the
          // browser's persisted active bill without waiting for its cache to expire.
          await page.reload();
          await expect(page.getByRole('table', { name: 'Cart lines' })).toContainText(rx.name);
          await linkPatient(page, patientName, 'Pharmacist signed');
          await expect(takePayment()).toBeEnabled();
          await takePayment().click();
          const payment = paySheet(page);
          await expect(payment.getByLabel('Cash received')).toHaveValue(cash);
          await payment.getByRole('button', { name: 'Take payment', exact: true }).click();
          const receipt = page.getByRole('region', { name: /^Receipt \d+ · Counter [A-Z0-9]{4}$/ });
          await expect(receipt).toBeVisible();
          await expect(receipt).toContainText(rx.name);
          await expect(receipt).toContainText(rx.batchNumber);
          await expect(receipt).toContainText(cash);

          const outcome = await readOutcome();
          expect(outcome).toMatchObject({
            sale: {
              branchId,
              status: 'COMPLETED',
              receiptNumber: expect.any(Number),
              completedAt: expect.any(Date),
              createdByUserId: pharmacistId,
            },
            tenders: [
              {
                branchId,
                type: 'CASH',
                amountMinor: totalMinor,
                cashReceivedMinor: totalMinor,
                changeGivenMinor: 0,
                actorId: pharmacistId,
                drawerSessionId: expect.any(String),
              },
            ],
            fills: [
              {
                branchId,
                idempotencyKey: `rx-reference:${sale.lineId}`,
                quantityCanonicalUnits: soldUnits,
                dispensedByUserId: pharmacistId,
              },
            ],
            signatures: [
              {
                actorUserId: sop.pharmacistId,
                signedAt: expect.any(Date),
                selfApprovalAuditId: null,
              },
            ],
          });
          const { receiptNumber } = outcome.sale;
          expect(outcome.signatures[0]!.signedAt!.getTime()).toBeLessThanOrEqual(
            outcome.sale.completedAt!.getTime()
          );
          await expect(receipt).toHaveAccessibleName(
            new RegExp(`^Receipt ${receiptNumber} · Counter `)
          );
          expect(await readStock()).toEqual(afterAllocation);
        });

        await test.step('Audit records the independent signature for the exact review and branch', async () => {
          await expect
            .poll(() =>
              tenant((tx) =>
                tx.auditLog.findMany({
                  where: {
                    organizationId,
                    source: 'TRPC',
                    action: 'pharmacyDispensing.decideReview',
                    AND: [
                      { input: { path: ['reviewItemId'], equals: sale.reviewId } },
                      { input: { path: ['kind'], equals: 'SIGN' } },
                    ],
                  },
                  select: { actorId: true, outcome: true, metadata: true },
                })
              )
            )
            .toMatchObject([
              {
                actorId: pharmacy.sop.pharmacistId,
                outcome: 'SUCCESS',
                metadata: { branchId },
              },
            ]);
        });
      } finally {
        await fixture.close();
      }
    });
  });
}
