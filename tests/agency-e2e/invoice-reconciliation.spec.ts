import { expect, test } from '@playwright/test';
import pg from 'pg';

import { signIn } from './sign-in';

// Diagnostic replay on a fresh Agency database. This deliberately posts a payment.
// The standard Agency seed resets the invoice amount but preserves its payment history.
test.beforeAll(async () => {
  const db = new pg.Client({ connectionString: process.env.AGENCY_E2E_DATABASE_URL });
  await db.connect();
  try {
    const { rows } = await db.query(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
    );
    expect(rows, 'Use the restricted Agency runtime database role').toEqual([
      { rolsuper: false, rolbypassrls: false },
    ]);
  } finally {
    await db.end();
  }
});

test('paying a sent invoice updates the ledger and prevents a negative balance on edit', async ({
  page,
}) => {
  await signIn(page);
  await page.goto('/finance');
  const invoices = page.getByRole('tab', { name: 'Invoices' });
  const payment = page.getByRole('button', { name: /AGENCY-E2E-001.*Paid \$/ });
  const edit = page.getByRole('button', { name: /AGENCY-E2E-001.*Atlas Launch E2E/ });
  const ledger = page.getByText('Payment for AGENCY-E2E-001', { exact: true });
  await expect(page.getByText('Atlas launch deposit E2E')).toBeVisible();
  await expect(ledger, 'Start the replay on a fresh Agency invoice database').toHaveCount(0);
  await invoices.click();
  await payment.click();
  await expect(
    page.getByText('No payments recorded yet.', { exact: true }),
    'The invoice diagnostic requires a freshly seeded invoice with zero payments'
  ).toBeVisible();
  await expect(payment).toContainText('$2,500 due');
  const amount = page.getByPlaceholder('0.00', { exact: true });
  await amount.fill('2500.01');
  await expect(page.getByText(/Amount exceeds/)).toBeVisible();
  const add = page.getByRole('button', { name: 'Add', exact: true });
  await expect(add).toBeDisabled();
  await amount.fill('1000');
  await page.getByPlaceholder('Bank transfer').fill('QA transfer');
  await add.click();
  await expect(payment).toContainText('$1,500 due');

  await page.getByRole('tab', { name: 'Transactions' }).click();
  await expect.soft(ledger, 'Payment should appear without a manual reload').toBeVisible();
  await page.reload();
  await expect(ledger).toBeVisible();

  await invoices.click();
  await edit.click();
  await page.getByPlaceholder('Rate', { exact: true }).fill('500');
  const save = page.getByRole('button', { name: 'Save changes' });
  await expect(save).toBeVisible();
  // A valid refusal may happen inline or when the editor submits the change.
  if (await save.isEnabled()) await save.click();
  await expect
    .soft(
      page.getByText(
        /(?:total|invoice).*(?:below|less than|lower than).*(?:payment|paid)|(?:paid|payment).*(?:exceed|greater than).*(?:total|invoice)/i
      ),
      'The editor must explain why the new amount cannot cover the recorded payment'
    )
    .toBeVisible();
  await page.reload();
  await invoices.click();
  await expect(payment, 'A rejected edit must preserve the invoice and payment').toContainText(
    '$1,500 due'
  );
  await payment.click();
  await expect(page.getByText('QA transfer', { exact: true })).toBeVisible();
});
