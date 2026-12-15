import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { Client } from 'pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { PHARMACY_E2E, PHARMACY_E2E_EXPECTED } from '../pharmacy-counter-fixture';

const { organizationId, branchId, cashierId, patientId, medicines } = PHARMACY_E2E;
const { otc } = medicines;
const otherBranchId = 'pharmacy_journey_5_other_branch';
const stripMinor = 2_500;
const stripUnits = 10;
const limitMinor = 4_000;
const repaymentMinor = 1_000;

// Use the default Chromium desktop/mobile projects against the locally seeded counter lane.
// Run with --workers=1: both viewports use the counter seed's physical stock.
test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy counter seed.');

async function inFixtureScope<T>(db: Client, run: () => Promise<T>): Promise<T> {
  await db.query('BEGIN');
  try {
    await db.query(
      "SELECT set_config('app.current_organization_id', $1, true), set_config('app.current_branch_id', $2, true), set_config('app.is_platform_admin', 'true', true)",
      [organizationId, branchId]
    );
    const result = await run();
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

async function seedAccounts(db: Client, familyId: string, familyName: string) {
  // Extend the existing synthetic counter seed. No grant changes: the cashier
  // remains assigned to the first branch only.
  await db.query(
    `INSERT INTO pharmacy_branches
      (id, "organizationId", code, name, "addressLine", city, "provinceCode", "updatedAt")
      SELECT $1, "organizationId", 'J5-2', 'Journey 5 second branch', '2 Synthetic Lane',
        city, "provinceCode", now()
      FROM pharmacy_branches WHERE "organizationId" = $2 AND id = $3
      ON CONFLICT (id) DO NOTHING`,
    [otherBranchId, organizationId, branchId]
  );
  await db.query(`INSERT INTO pharmacy_jurisdiction_rule_sets
    (id, code, version, "effectiveFrom", "licenceCategories", "permittedSchedules",
     "prescriptionOnlyClasses", "prescriptionRetentionDays", "controlledRegisterFlags",
     "pharmacistCoverageRule", "recordRetentionByClass")
    VALUES ('jurisdiction_pharmacy_journey_5', 'PHARMACY-JOURNEY-5', 1, '2026-09-01',
      '{"provisional":false,"values":["PHARMACY"]}', '{"provisional":false,"values":["RX"]}',
      '{"provisional":false,"values":[]}', '{"provisional":false,"values":{}}',
      '{"provisional":false,"values":{}}',
      '{"provisional":false,"values":{"presenceHours":{"timeZone":"Asia/Karachi","windows":[{"days":[0,1,2,3,4,5,6],"start":"00:00","end":"24:00"}]}}}',
      '{"provisional":false,"values":{}}') ON CONFLICT (id) DO NOTHING`);
  await db.query(
    `INSERT INTO pharmacy_branch_regulatory_profiles
      (id, "organizationId", "branchId", version, "effectiveFrom", "provinceCode",
       "jurisdictionRuleSetId", premises, "licenceCategory", "licenceNumber", "licenceValidFrom",
       "licenceValidTo", "licenceEvidenceFileRef", "permittedSchedules", "qualifiedPersonRegistration",
       "qualifiedPersonValidFrom", "qualifiedPersonValidTo", "qualifiedPersonCoverageRosterRef",
       "fiscalStatus", "retentionPolicy")
      SELECT 'regulatory_pharmacy_counter_e2e', "organizationId", id, 1, '2026-09-01',
        "provinceCode", 'jurisdiction_pharmacy_journey_5',
        jsonb_build_object('addressLine', "addressLine", 'city', city), 'PHARMACY',
        'SYNTHETIC-JOURNEY-5', '2026-09-01', '2040-01-01', 'evidence://journey-5/licence',
        ARRAY['RX'], 'J5-QP', '2026-09-01', '2040-01-01', 'evidence://journey-5/roster',
        'REGISTERED', '{}'
      FROM pharmacy_branches WHERE "organizationId" = $1 AND id = $2 ON CONFLICT (id) DO NOTHING`,
    [organizationId, branchId]
  );
  await db.query(
    `INSERT INTO pharmacy_patient_consents
      (id, "organizationId", "patientId", purpose, channel, version, granted, "recordedByUserId")
      VALUES ('journey_5_consent', $1, $2, 'LOYALTY', 'IN_PERSON', 1, true, $3) ON CONFLICT DO NOTHING`,
    [organizationId, patientId, PHARMACY_E2E.adminId]
  );
  await db.query(
    `INSERT INTO pharmacy_customers (id, "organizationId", "patientId", "displayName", "updatedAt")
      VALUES ('journey_5_payer', $1, $2, 'Journey 5 synthetic payer', now())
      ON CONFLICT ("organizationId", "patientId") DO NOTHING`,
    [organizationId, patientId]
  );
  for (const [id, branch, name] of [
    [familyId, branchId, familyName],
    [familyId + '_other', otherBranchId, familyName + ' other branch'],
  ]) {
    const account = await db.query(
      `INSERT INTO pharmacy_family_accounts
        (id, "organizationId", "branchId", "payerCustomerId", "displayName", "creditLimitMinor", "updatedAt")
        SELECT $1, "organizationId", $2, id, $3, $4, now()
        FROM pharmacy_customers WHERE "organizationId" = $5 AND "patientId" = $6
        RETURNING "payerCustomerId"`,
      [id, branch, name, limitMinor, organizationId, patientId]
    );
    expect(account.rows).toHaveLength(1);
    await db.query(
      `INSERT INTO pharmacy_family_members (id, "organizationId", "branchId", "familyAccountId", "customerId")
        VALUES ($1, $2, $3, $4, $5)`,
      [id + '_member', organizationId, branch, id, account.rows[0].payerCustomerId]
    );
  }
}

async function openCashierCounter(page: Page) {
  const counterPath = `/pharmacy/counter?branchId=${branchId}`;
  await page.goto(`/login?callbackUrl=${encodeURIComponent(counterPath)}`);
  // Toggling password visibility verifies the login form has hydrated before submit.
  await page.getByRole('button', { name: 'Show password' }).click();
  await expect(page.getByLabel('Password', { exact: true })).toHaveAttribute('type', 'text');
  await page.getByRole('button', { name: 'Hide password' }).click();
  await page.getByLabel('Email').fill(PHARMACY_E2E.cashierEmail);
  await page.getByLabel('Password', { exact: true }).fill(process.env.PHARMACY_E2E_ADMIN_PASSWORD!);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const workspace = page.getByRole('button', { name: /Fathom Pharmacy E2E/i });
  const counter = page.getByRole('heading', { name: 'Counter', level: 1 });
  await expect(counter.or(workspace)).toBeVisible({ timeout: 90_000 });
  if (await workspace.isVisible()) await workspace.click();
  await expect(counter).toBeVisible({ timeout: 90_000 });
  await expect(page).toHaveURL(new RegExp(`/pharmacy/counter\\?branchId=${branchId}$`));
  await page.getByLabel('Opening cash', { exact: true }).fill('0');
  await page.getByRole('button', { name: 'Open cash drawer', exact: true }).click();
  await expect(
    page.getByRole('status').filter({ hasText: 'Cash drawer opened for this counter' })
  ).toBeVisible();
  await expect(page.getByLabel('Scan or search')).toBeEnabled();
}

async function startStripSale(page: Page, familyId: string, familyName: string) {
  await page.getByLabel('Scan or search').fill(otc.brandName);
  const results = page.getByRole('list', { name: 'Search results' });
  await results
    .getByRole('button', { name: `Quantity or batch first: ${otc.brandName}`, exact: true })
    .click();
  const nextLine = page.getByRole('region', { name: 'Next line' });
  await expect(nextLine).toContainText(otc.name);
  await nextLine.getByRole('radio', { name: /Strip/ }).click();
  await expect(nextLine.getByLabel('Quantity', { exact: true })).toHaveValue('1');
  await nextLine.getByRole('button', { name: /Add to cart/ }).click();
  await expect(page.getByRole('table', { name: 'Cart lines' })).toContainText(otc.name);
  await page
    .getByRole('button', { name: new RegExp(`^(Patient|${PHARMACY_E2E.patientName})`) })
    .click();
  const search = page.getByLabel('Find patient');
  await search.fill(PHARMACY_E2E.patientName);
  await search.press('Enter');
  await page.getByRole('button', { name: new RegExp(PHARMACY_E2E.patientName) }).click();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /^Loyalty|loyalty points/i }).click();
  await page.getByRole('button', { name: 'Link selected patient' }).click();
  await expect(page.getByText('Loyalty customer linked to this bill.')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.keyboard.press('F9');
  const payment = page.getByRole('dialog', { name: /^Take payment/ });
  await payment
    .getByRole('group', { name: 'Payment method' })
    .getByRole('button', { name: 'Khata', exact: true })
    .click();
  const accounts = payment.getByLabel('Family Khata account');
  await accounts.selectOption(familyId);
  await expect(accounts.locator('option:checked')).toContainText(familyName);
  await expect(accounts.locator('option', { hasText: familyName + ' other branch' })).toHaveCount(
    0
  );
  const amount = payment.getByLabel('Amount', { exact: true });
  await expect(amount).toHaveAttribute('placeholder', PHARMACY_E2E_EXPECTED.otcStripPrice);
  await expect(amount).toHaveValue(''); // Leaving it blank charges the full balance shown.
  return payment;
}

test('cashier charges one strip to Khata, refuses an over-limit bill, and records cash repayment', async ({
  page,
  isMobile,
  baseURL,
}) => {
  test.setTimeout(180_000);
  page.setDefaultTimeout(20_000);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'];
  if (
    !baseURL ||
    !loopback.includes(new URL(baseURL).hostname) ||
    process.env.STAGING_DEMO_SEED === '1'
  ) {
    throw new Error('Journey 5 requires a loopback app and a disposable local database.');
  }
  const connectionString = resolvePharmacyE2eDatabaseUrl();
  if (!loopback.includes(new URL(connectionString).hostname)) {
    throw new Error('Journey 5 database must be on loopback.');
  }
  await page.setViewportSize(isMobile ? { width: 375, height: 812 } : { width: 1440, height: 900 });

  const token = randomUUID();
  const familyId = 'journey_5_' + token;
  const familyName = 'Journey 5 family ' + token;
  const db = new Client({ connectionString });
  await db.connect();
  try {
    await inFixtureScope(db, () => seedAccounts(db, familyId, familyName));
    const stock = async () => {
      const { rows } = await db.query<{ onHandUnits: number }>(
        `SELECT b."onHandUnits" FROM pharmacy_stock_balances b
          JOIN pharmacy_inventory_lots lot ON lot.id = b."inventoryLotId"
            AND lot."organizationId" = b."organizationId" AND lot."branchId" = b."branchId"
          WHERE b."organizationId" = $1 AND b."branchId" = $2 AND b."stockLocationId" = $3
            AND lot."manufacturingBatchId" = $4 AND b.disposition = 'AVAILABLE'`,
        [organizationId, branchId, PHARMACY_E2E.stockLocationId, otc.batchId]
      );
      expect(rows).toHaveLength(1);
      return rows[0]!.onHandUnits;
    };
    const events = async () =>
      (
        await db.query(
          `SELECT id, kind, "amountMinor", "settlesChargeId", "actorId", "branchId", "familyAccountId"
        FROM pharmacy_khata_events WHERE "organizationId" = $1 AND "familyAccountId" IN ($2, $3)
        ORDER BY "occurredAt", id`,
          [organizationId, familyId, familyId + '_other']
        )
      ).rows;
    const before = await inFixtureScope(db, stock);
    expect(before).toBeGreaterThanOrEqual(2 * stripUnits);
    await openCashierCounter(page);

    const receiptNo = await test.step('Sell one strip on Khata without approval', async () => {
      const payment = await startStripSale(page, familyId, familyName);
      await expect(payment.getByText(/Ledger balance 0\.00/)).toBeVisible();
      await payment.getByRole('button', { name: 'Take payment', exact: true }).click();
      const receipt = page.getByRole('region', { name: /^Receipt \d+ · Counter [A-Z0-9]{4}$/ });
      await expect(receipt).toBeVisible();
      await expect(receipt).toContainText(otc.name);
      await expect(receipt).toContainText(otc.batchNumber);
      await expect(receipt).toContainText(PHARMACY_E2E_EXPECTED.otcStripPrice);
      const label = (await receipt.getAttribute('aria-label'))!;
      await page.keyboard.press('Escape');
      await expect(receipt).toBeHidden();
      return Number(label.match(/^Receipt (\d+)/)![1]);
    });

    const deviceId = await page.evaluate(() =>
      localStorage.getItem('devfathom.pharmacy.counter.device')
    );
    expect(deviceId).toMatch(/^counter-/);
    const chargeId = await inFixtureScope(db, async () => {
      expect(await stock()).toBe(before - stripUnits);
      const { rows } = await db.query(
        `SELECT s.status, t.type, t."amountMinor", t."actorId", t."drawerSessionId"
          FROM pharmacy_sales s JOIN pharmacy_tenders t ON t."saleId" = s.id
            AND t."organizationId" = s."organizationId" AND t."branchId" = s."branchId"
          WHERE s."organizationId" = $1 AND s."branchId" = $2
            AND s."receiptNumber" = $3 AND s."receiptDeviceId" = $4`,
        [organizationId, branchId, receiptNo, deviceId]
      );
      expect(rows).toEqual([
        {
          status: 'COMPLETED',
          type: 'CREDIT',
          amountMinor: stripMinor,
          actorId: cashierId,
          drawerSessionId: null,
        },
      ]);
      const ledger = await events();
      expect(ledger).toEqual([
        {
          id: expect.any(String),
          kind: 'CHARGE',
          amountMinor: stripMinor,
          settlesChargeId: null,
          actorId: cashierId,
          branchId,
          familyAccountId: familyId,
        },
      ]);
      return ledger[0].id as string;
    });

    await test.step('Refuse the second strip without manager approval, then void the bill', async () => {
      await page
        .getByLabel(isMobile ? 'Phone payment' : 'Bill total', { exact: true })
        .getByRole('button', { name: 'Start next bill', exact: true })
        .click();
      const payment = await startStripSale(page, familyId, familyName);
      await expect(payment.getByText(/Ledger balance 25\.00/)).toBeVisible();
      await expect(payment.getByText(/This charge exceeds the family credit limit/)).toBeVisible();
      await expect(
        payment.getByRole('img', { name: '50.00 of 40.00 limit used, over the limit' })
      ).toBeVisible();
      await expect(
        payment.getByRole('button', { name: 'Take payment', exact: true })
      ).toBeDisabled();
      await page.keyboard.press('Escape');
      await expect(payment).toBeHidden();
      await page.keyboard.press('Shift+F4');
      const confirmation = page.getByRole('dialog', { name: 'Void this bill?' });
      const reason = confirmation.getByRole('radio', { name: 'Duplicate bill' });
      await reason.focus();
      await reason.press('Space');
      await confirmation.getByRole('button', { name: 'Void bill', exact: true }).click();
      await expect(page.getByRole('status').filter({ hasText: /Bill voided/i })).toBeVisible();
      await inFixtureScope(db, async () => {
        expect(await stock()).toBe(before - stripUnits);
        expect((await events()).map(({ id }) => id)).toEqual([chargeId]);
      });
    });

    const repaymentReference =
      await test.step('Refuse overpayment, then receive PKR 10 cash', async () => {
        await page
          .locator('[data-counter-action-bar]')
          .getByRole('button', { name: 'More', exact: true })
          .click();
        await page.getByRole('button', { name: 'Khata payment', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: 'Khata payment', exact: true });
        await dialog.getByLabel('Find account').fill(familyName);
        await dialog
          .getByRole('radio', {
            name: new RegExp(`^${familyName}(?:···\\d{4})? Owes PKR 25\\.00$`),
          })
          .click();
        await expect(
          dialog.getByRole('radio', { name: new RegExp(familyName + ' other branch') })
        ).toHaveCount(0);
        await expect(dialog.getByLabel('Tender', { exact: true })).toHaveValue('CASH');
        const amount = dialog.getByLabel('Amount received (PKR)');
        const record = dialog.getByRole('button', { name: 'Record payment', exact: true });
        await amount.fill('25.01');
        await expect(
          dialog.getByText('The account owes PKR 25.00. Enter that amount or less.')
        ).toBeVisible();
        await expect(amount).toHaveAttribute('aria-invalid', 'true');
        await expect(record).toBeDisabled();
        await inFixtureScope(db, async () => {
          expect((await events()).map(({ id }) => id)).toEqual([chargeId]);
        });
        await amount.fill('10.00');
        await record.click();
        const slip = dialog.getByRole('region', { name: 'Khata payment recorded' });
        await expect(slip.getByRole('status')).toContainText(
          `PKR 10.00 received from ${familyName}`
        );
        await expect(slip).toContainText('Tender: Cash');
        await expect(slip).toContainText('Balance still owed: PKR 15.00');
        const status = await slip.getByRole('status').innerText();
        expect(status).toMatch(/Reference [\w-]+\./);
        return status.match(/Reference ([\w-]+)\./)![1]!;
      });

    await test.step('Reconcile stock, receivables, the cash drawer, and the audit row', async () => {
      await inFixtureScope(db, async () => {
        expect(await stock()).toBe(before - stripUnits);
        expect(await events()).toEqual([
          {
            id: chargeId,
            kind: 'CHARGE',
            amountMinor: stripMinor,
            settlesChargeId: null,
            actorId: cashierId,
            branchId,
            familyAccountId: familyId,
          },
          {
            id: expect.any(String),
            kind: 'PAYMENT',
            amountMinor: repaymentMinor,
            settlesChargeId: chargeId,
            actorId: cashierId,
            branchId,
            familyAccountId: familyId,
          },
        ]);
        const receipt = await db.query(
          `SELECT t.reference, t.kind, t.status, t."amountMinor", t."createdByUserId",
              a."sourceKind", a."amountMinor" AS "allocatedMinor"
            FROM pharmacy_bookkeeping_transactions t JOIN pharmacy_bookkeeping_allocations a
              ON a."transactionId" = t.id AND a."organizationId" = t."organizationId"
            WHERE t."organizationId" = $1 AND t."branchId" = $2 AND a."sourceId" = $3`,
          [organizationId, branchId, familyId]
        );
        expect(receipt.rows).toEqual([
          {
            reference: repaymentReference,
            kind: 'CUSTOMER_RECEIPT',
            status: 'POSTED',
            amountMinor: repaymentMinor,
            createdByUserId: cashierId,
            sourceKind: 'CUSTOMER_KHATA',
            allocatedMinor: repaymentMinor,
          },
        ]);
        const drawer = await db.query(
          `SELECT m.kind, m."amountMinor", m."actorId", d."openingFloatMinor", d."operatingCashierId"
            FROM pharmacy_drawer_movements m JOIN pharmacy_drawer_sessions d
              ON d.id = m."drawerSessionId" AND d."organizationId" = m."organizationId"
            WHERE d."organizationId" = $1 AND d."branchId" = $2 AND d."deviceId" = $3
              AND m.kind = 'PAID_IN'`,
          [organizationId, branchId, deviceId]
        );
        expect(drawer.rows).toEqual([
          {
            kind: 'PAID_IN',
            amountMinor: repaymentMinor,
            actorId: cashierId,
            openingFloatMinor: 0,
            operatingCashierId: cashierId,
          },
        ]);
      });
      await expect
        .poll(async () =>
          inFixtureScope(
            db,
            async () =>
              (
                await db.query(
                  `SELECT "actorId", source, outcome, metadata->>'branchId' AS "branchId",
            (input->>'amountMinor')::int AS "amountMinor", input->>'tender' AS tender
          FROM audit_logs WHERE "organizationId" = $1 AND action = 'pharmacySales.recordKhataPayment'
            AND input->>'familyAccountId' = $2`,
                  [organizationId, familyId]
                )
              ).rows
          )
        )
        .toEqual([
          {
            actorId: cashierId,
            source: 'TRPC',
            outcome: 'SUCCESS',
            branchId,
            amountMinor: repaymentMinor,
            tender: 'CASH',
          },
        ]);
    });
  } finally {
    await db.end();
  }
});
