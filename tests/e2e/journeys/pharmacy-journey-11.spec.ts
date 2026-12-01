import { expect, test, type Locator, type Page } from '@playwright/test';

import { chooseSelectField } from '../fixtures/select-field';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';
import { readSubstitutionEffects, stageSubstitutionBills } from './pharmacy-journey-11-fixture';

/**
 * Run with the existing Desktop Chrome and Pixel 7 projects against the seeded, local pharmacy
 * app. The fixture supplements scripts/seed-pharmacy-e2e.ts with three untendered review bills.
 * Counter #2392 doesn't change this surface. After Dashboard #2437, recheck the other-branch
 * exclusion because it shares the revised clinical review scope. Neither PR changes these locators.
 */
const route = '/pharmacy/substitution';
const password = () => {
  const value = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!value) throw new Error('The synthetic pharmacy E2E password is required.');
  return value;
};

async function signIn(page: Page, email: string) {
  await page.goto(`/login?callbackUrl=${encodeURIComponent(route)}`);
  // Wait for the real client form before submitting, not the server-rendered fallback.
  const form = page.locator('form[action="/login/submit"]');
  await expect(form).toHaveAttribute('data-hydrated', 'true', { timeout: 15_000 });
  await form.getByLabel('Email', { exact: true }).fill(email);
  await form.getByLabel('Password', { exact: true }).fill(password());
  await form.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(/\/pharmacy\/substitution$/, { timeout: 60_000 });
}

async function openList(control: Locator) {
  await expect(control).toHaveAttribute('aria-haspopup', 'listbox');
  await control.click();
  await expect(control).toHaveAttribute('aria-expanded', 'true');
}

test('a pharmacist records one bill’s substitution and the next bill starts clean', async ({
  page,
  browserName,
  isMobile,
  baseURL,
}) => {
  test.setTimeout(90_000);
  expect(browserName).toBe('chromium');
  if (!baseURL || !['localhost', '127.0.0.1', '[::1]'].includes(new URL(baseURL).hostname))
    throw new Error('Journey 11 requires a loopback app origin.');
  await page.setViewportSize(isMobile ? { width: 375, height: 812 } : { width: 1440, height: 900 });
  await page
    .context()
    .route('**/*', (request) =>
      new URL(request.request().url()).origin === new URL(baseURL).origin
        ? request.continue()
        : request.abort()
    );

  const staged = await stageSubstitutionBills();
  const [first, second, otherBranch] = staged.bills;
  const before = await readSubstitutionEffects(staged);
  expect(before.evidence).toEqual([]);
  expect(before.audit).toEqual([]);
  expect(before.stock).toEqual([
    expect.objectContaining({
      branchId: PHARMACY_E2E.branchId,
      disposition: 'AVAILABLE',
      onHandUnits: PHARMACY_E2E.medicines.rx.onHandUnits,
    }),
  ]);
  expect(before.money).toEqual(
    staged.bills.map((bill) => ({
      id: bill.id,
      branchId: bill.branchId,
      status: 'OPEN',
      receiptNumber: null,
      billMinor: bill.quantity * bill.unitPriceMinor,
      tenders: 0,
      paidMinor: 0,
    }))
  );

  await test.step('refuse substitution access to the seeded cashier', async () => {
    // A separate fresh page context is unnecessary here. Sign out by clearing this isolated
    // browser context’s session before switching to the pharmacist.
    await signIn(page, PHARMACY_E2E.cashierEmail);
    await expect(
      page.getByRole('heading', { name: 'You do not have substitution access' })
    ).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('combobox', { name: 'Prescription line' })).toHaveCount(0);
    await page.context().clearCookies();
  });

  await signIn(page, PHARMACY_E2E.pharmacistEmail);
  await expect(page.getByRole('heading', { name: 'Substitution', level: 1 })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Choose a prescription line' })).toBeVisible({
    timeout: 30_000,
  });

  const linePicker = page.getByRole('combobox', { name: 'Prescription line' });
  const supplied = page.getByRole('combobox', { name: 'Supplied presentation' });
  const suppliedLabel = supplied.locator('[data-slot="select-value"]');
  const prescribed = page.getByRole('textbox', { name: 'Prescribed presentation' });
  const basis = page.getByRole('textbox', { name: 'Equivalence basis' });
  const rule = page.getByRole('textbox', { name: 'Governing rule reference' });
  const communication = page.getByRole('textbox', { name: 'Patient communication', exact: true });
  const acknowledgement = page.getByRole('checkbox', {
    name: 'Patient communication was acknowledged',
  });
  const record = page.getByRole('button', { name: 'Record substitution', exact: true });
  const success = page.getByRole('status').filter({ hasText: 'Substitution evidence recorded.' });
  const explanation = 'Synthetic equivalent capsule, same strength and route.';
  const ruleReference = 'SYNTHETIC-E2E-FORMULARY-11';
  const patientResponse = 'Offered the alternative. The synthetic patient acknowledged it.';

  await test.step('show the offer, scope it to the assigned branch, and refuse an unacknowledged write', async () => {
    await openList(linePicker);
    await expect(page.getByRole('option', { name: second.option, exact: true })).toBeVisible();
    await expect(page.getByRole('option', { name: otherBranch.option, exact: true })).toHaveCount(
      0
    );
    await page.getByRole('option', { name: first.option, exact: true }).click();
    await expect(prescribed).toHaveValue(first.prescribed);
    await expect(suppliedLabel).toHaveText('Select supplied presentation');
    await openList(supplied);
    const offer = page.getByRole('option', { name: staged.alternative.label, exact: true });
    await expect(offer).toBeVisible();
    await offer.click();
    await expect(suppliedLabel).toHaveText(staged.alternative.label);
    await basis.fill(explanation);
    await rule.fill(ruleReference);
    await communication.fill(patientResponse);
    await expect(acknowledgement).not.toBeChecked();
    await expect(record).toBeDisabled();
    expect(await readSubstitutionEffects(staged)).toEqual(before);
  });

  await test.step('save the acknowledged offer only on the first bill, without dispensing or taking money', async () => {
    await acknowledgement.check();
    await expect(record).toBeEnabled();
    await record.click();
    await expect(success).toBeVisible();
    const after = await readSubstitutionEffects(staged);
    expect(after.stock).toEqual(before.stock);
    expect(after.movementCount).toBe(before.movementCount);
    expect(after.money).toEqual(before.money);
    expect(after.evidence).toEqual([
      {
        saleLineId: first.saleLineId,
        prescriptionLineId: first.prescriptionLineId,
        prescribedPresentationId: first.prescribedId,
        suppliedPresentationId: staged.alternative.id,
        equivalenceBasis: explanation,
        patientCommunication: patientResponse,
        jurisdictionRuleRef: ruleReference,
        actorUserId: PHARMACY_E2E.pharmacistId,
      },
    ]);
    expect(after.audit).toEqual([
      {
        action: 'pharmacyDispensing.recordSubstitution',
        source: 'TRPC',
        outcome: 'SUCCESS',
        actorId: PHARMACY_E2E.pharmacistId,
        branchId: first.branchId,
        saleLineId: first.saleLineId,
        prescriptionLineId: first.prescriptionLineId,
      },
    ]);

    await chooseSelectField(linePicker, { label: second.option });
    await expect(prescribed).toHaveValue(second.prescribed);
    await expect(success).toHaveCount(0);
    expect(await readSubstitutionEffects(staged)).toEqual(after);
  });

  await test.step('require new evidence and acknowledgement for a different bill', async () => {
    const state = {
      supplied: await suppliedLabel.innerText(),
      basis: await basis.inputValue(),
      rule: await rule.inputValue(),
      communication: await communication.inputValue(),
      acknowledged: await acknowledgement.isChecked(),
      canRecord: await record.isEnabled(),
    };
    // Develop bug: substitution-console.tsx:91 reuses the form when the sale line changes,
    // retaining the previous evidence and acknowledgement (substitution-form.tsx:28).
    test.fail(true, 'Switching bills on Substitution does not reset form state');
    expect(state).toEqual({
      supplied: 'Select supplied presentation',
      basis: '',
      rule: '',
      communication: '',
      acknowledged: false,
      canRecord: false,
    });
  });
});
