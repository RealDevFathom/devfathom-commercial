import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import pg from 'pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../scripts/pharmacy-e2e-environment';
import { PHARMACY_E2E } from './pharmacy-counter-fixture';
import { seedSyntheticOwner } from './screens/synthetic-owner';

test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy browser fixture.');
test.describe.configure({ mode: 'default' });

const financePath = `/pharmacy/finance?branch=${PHARMACY_E2E.branchId}`;
const owner = {
  organizationId: PHARMACY_E2E.organizationId,
  userId: 'user_ph10_finance_e2e_owner',
  email: 'finance-ph10@pharmacy-e2e.invalid',
  name: 'Synthetic Finance Owner',
  roleId: 'role_ph10_finance_e2e_owner',
  sourceUserId: PHARMACY_E2E.adminId,
};
const section = (page: Page, name: string) =>
  page.locator('[data-slot="section-card"]').filter({ has: page.getByRole('heading', { name }) });
const field = (form: Locator, name: string) => form.locator(`[name="${name}"]`);

async function select(form: Locator, name: string, option: string) {
  const trigger = form.getByRole('combobox', { name, exact: true });
  await expect(trigger).toHaveAttribute('data-slot', 'select-trigger');
  await trigger.click();
  await form.page().getByRole('option', { name: option, exact: true }).click();
}

async function expectDraft(form: Locator, values: Record<string, string>) {
  for (const [name, value] of Object.entries(values)) {
    await expect.soft(field(form, name), name).toHaveValue(value);
  }
}

async function expectFocusedError(form: Locator, message: string) {
  const error = form.page().getByRole('alert').filter({ hasText: message });
  await expect(error).toBeVisible({ timeout: 30_000 });
  await expect.soft(error).toBeFocused({ timeout: 2_000 });
  await expect.soft(error).toBeInViewport();
  await expect.soft(form.getByRole('alert').filter({ hasText: message })).toHaveCount(1);
}

async function withFixtureDb<T>(run: (db: pg.Client) => Promise<T>) {
  const db = new pg.Client({ connectionString: resolvePharmacyE2eDatabaseUrl() });
  await db.connect();
  try {
    const role = await db.query(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
    );
    expect(role.rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
    await db.query('SELECT set_config($1, $2, false)', [
      'app.current_organization_id',
      PHARMACY_E2E.organizationId,
    ]);
    return await run(db);
  } finally {
    await db.end();
  }
}

async function financeRows() {
  return withFixtureDb(async (db) => {
    const { rows } = await db.query(
      `SELECT
        (SELECT count(*)::int FROM pharmacy_tax_profile_versions
         WHERE "organizationId" = $1 AND "branchId" = $2) AS profiles,
        (SELECT count(*)::int FROM pharmacy_tax_rule_versions
         WHERE "organizationId" = $1) AS rules,
        (SELECT count(*)::int FROM pharmacy_bookkeeping_transactions
         WHERE "organizationId" = $1 AND "branchId" = $2) AS transactions,
        (SELECT count(*)::int FROM finance_journal_entries
         WHERE "organizationId" = $1 AND "branchId" = $2) AS journals`,
      [PHARMACY_E2E.organizationId, PHARMACY_E2E.branchId]
    );
    return rows[0] as { profiles: number; rules: number; transactions: number; journals: number };
  });
}

test.beforeAll(async ({ baseURL }) => {
  const database = new URL(resolvePharmacyE2eDatabaseUrl());
  if (
    process.env.STAGING_DEMO_SEED === '1' ||
    !['127.0.0.1', 'localhost'].includes(database.hostname)
  )
    throw new Error('The pharmacy finance browser replay requires a local disposable database.');
  if (!baseURL || !['127.0.0.1', 'localhost', 'www.localhost'].includes(new URL(baseURL).hostname))
    throw new Error('The pharmacy finance browser replay requires a local app server.');
  // The counter administrator is not a finance owner. Use the existing system Owner rule
  // on this disposable fixture without adding a permission override or changing the app.
  await withFixtureDb((db) => seedSyntheticOwner(db, owner));
});

test.beforeEach(async ({ page }) => {
  test.slow();
  await page.goto(`/login?${new URLSearchParams({ callbackUrl: financePath })}`);
  const password = page.locator('input[name="password"]');
  await expect(async () => {
    if ((await password.getAttribute('type')) === 'password')
      await page.getByRole('button', { name: 'Show password' }).click();
    await expect(password).toHaveAttribute('type', 'text', { timeout: 1_000 });
  }).toPass({ timeout: 30_000 });
  await page.getByLabel('Email').fill(owner.email);
  await password.fill(process.env.PHARMACY_E2E_ADMIN_PASSWORD!);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL((url) => url.pathname === '/pharmacy/finance', {
    timeout: 90_000,
  });
  await expect(page.getByRole('heading', { name: 'Finance', exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.locator('select[name="branch"]')).toHaveValue(PHARMACY_E2E.branchId, {
    timeout: 60_000,
  });
});

test('refused tax profile retains the full draft and focuses its error without publishing', async ({
  page,
}) => {
  const tax = section(page, 'Publish tax profile');
  const draft = {
    profileName: 'Pharmacy QA tax draft',
    approvalReference: 'QA-TAX-APPROVAL',
    effectiveFrom: '2099-07-01',
    effectiveTo: '2099-08-01',
    medicineHs: '3004',
    frontShopHs: '3304',
    rate: '101',
    sroReference: 'QA-SRO',
  };

  for (const [name, value] of Object.entries(draft)) await field(tax, name).fill(value);
  await select(tax, 'Price mode', 'Tax exclusive');
  const before = await financeRows();
  await tax.getByRole('button', { name: 'Publish approved version' }).press('Enter');

  await expectFocusedError(tax, 'The tax rate must be between 0 and 100 percent.');
  await expectDraft(tax, { ...draft, priceMode: 'EXCLUSIVE' });
  await expect
    .soft(tax.getByRole('combobox', { name: 'Price mode' }))
    .toContainText('Tax exclusive');
  expect(await financeRows()).toEqual(before);
});

test('duplicate expense retains the draft and focuses its error without a second posting', async ({
  page,
}) => {
  const movement = section(page, 'Record money movement');
  const post = movement.getByRole('button', { name: 'Post transaction' });
  const reference = `QA-EXP-${randomUUID()}`;
  await select(movement, 'Workflow', 'Expense');
  await select(movement, 'Currency', 'PKR');
  await field(movement, 'reference').fill(reference);
  await field(movement, 'amount').fill('25.50');
  await field(movement, 'occurredAt').fill('2026-09-02');
  await field(movement, 'counterpartyName').fill('QA power company');
  const before = await financeRows();
  await post.press('Enter');
  await expect(page.getByText('Transaction posted and journal balanced.')).toBeVisible({
    timeout: 30_000,
  });
  await expect(field(movement, 'reference')).toHaveValue('');
  const posted = await financeRows();
  expect(posted).toEqual({
    ...before,
    transactions: before.transactions + 1,
    journals: before.journals + 1,
  });

  const draft = {
    reference,
    amount: '32.75',
    counterpartyName: 'QA power company',
    memo: 'QA duplicate expense draft',
    occurredAt: '2026-09-03',
  };
  for (const [name, value] of Object.entries(draft)) await field(movement, name).fill(value);
  await select(movement, 'Workflow', 'Expense');
  await select(movement, 'Currency', 'PKR');
  await select(movement, 'Pay from / receive into', 'Cash / petty cash');
  await post.press('Enter');

  await expectFocusedError(
    movement,
    'The finance action could not be completed. Review the fields and try again.'
  );
  await expectDraft(movement, {
    ...draft,
    transactionKind: 'EXPENSE',
    currency: 'PKR',
    fundingAccount: 'CASH',
  });
  await expect.soft(movement.getByRole('combobox', { name: 'Workflow' })).toContainText('Expense');
  await expect
    .soft(movement.getByRole('combobox', { name: 'Pay from / receive into' }))
    .toContainText('Cash / petty cash');
  expect(await financeRows()).toEqual(posted);
});

test('the native tax form redirects on refusal without publishing', async ({ page }) => {
  // The workspace streams its loading boundary. Read the actual authenticated HTML form
  // and submit its native controls without hydration or a Next action request header.
  const documentResponse = await page.request.get(financePath);
  expect(documentResponse.ok()).toBe(true);
  const native = await page.evaluate(
    (html) => {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const form = doc.querySelector('input[name="action"][value="tax"]')?.closest('form');
      if (!form) throw new Error('The server response did not render a native tax form.');
      return {
        method: form.getAttribute('method'),
        action: form.getAttribute('action'),
        enctype: form.getAttribute('enctype'),
        fields: Array.from(new FormData(form), ([name, value]) => [name, String(value)] as const),
      };
    },
    await documentResponse.text()
  );
  expect(native.method).toBe('POST');
  expect(native.enctype).toBe('multipart/form-data');
  expect(native.fields.some(([name]) => name.startsWith('$ACTION_'))).toBe(true);

  const fields = new FormData();
  for (const [name, value] of native.fields) fields.append(name, value);
  for (const [name, value] of Object.entries({
    profileName: 'QA native tax refusal',
    approvalReference: 'QA-NATIVE-APPROVAL',
    effectiveFrom: '2099-07-01',
    medicineHs: '3004',
    frontShopHs: '3304',
    rate: '101',
  })) {
    fields.set(name, value);
  }

  const before = await financeRows();
  const action = new URL(native.action || documentResponse.url(), documentResponse.url());
  const refusal = await page.request.post(action.href, {
    multipart: fields,
    maxRedirects: 0,
    headers: { origin: action.origin },
  });
  expect(refusal.status()).toBe(303);
  const location = new URL(refusal.headers()['location'], action);
  expect(location.pathname).toBe('/pharmacy/finance');
  expect(location.searchParams.get('branch')).toBe(PHARMACY_E2E.branchId);
  expect(location.searchParams.get('kind')).toBe('error');
  expect(location.searchParams.get('notice')).toBe(
    'The tax rate must be between 0 and 100 percent.'
  );
  await page.goto(location.href);
  await expect(
    page.getByRole('alert').filter({ hasText: 'The tax rate must be between' })
  ).toBeVisible();
  expect(await financeRows()).toEqual(before);
});
