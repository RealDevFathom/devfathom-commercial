import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { hash } from 'bcryptjs';
import { Client } from 'pg';
import { PHARMACY_ROLE_TEMPLATES } from '../../src/lib/vertical-catalog';

test('a signed-in Finance recorder can find and cancel a backdated payment outside the recent 50', async ({
  page,
  baseURL,
}) => {
  const ownerUrl = process.env.PHARMACY_DB_TEST_OWNER_URL;
  const runtimeUrl = process.env.DATABASE_URL;
  if (!baseURL || !ownerUrl || !runtimeUrl)
    throw new Error('A disposable Finance fixture is required.');
  const app = new URL(baseURL);
  const owner = new URL(ownerUrl);
  const runtime = new URL(runtimeUrl);
  if (
    ![app, owner, runtime].every(({ hostname }) => ['127.0.0.1', 'localhost'].includes(hostname)) ||
    [owner, runtime].some(
      (url) => url.searchParams.has('host') || url.searchParams.has('hostaddr')
    ) ||
    owner.host !== runtime.host ||
    owner.pathname !== runtime.pathname ||
    owner.username === runtime.username ||
    !/(?:^|[_-])(test|e2e)(?:[_-]|$)/.test(owner.pathname.slice(1))
  )
    throw new Error('Use separate restricted roles on the same disposable loopback database.');

  const org = `finance-draft-${randomUUID().slice(0, 8)}`;
  const branch = org + '-admitted';
  const otherBranch = org + '-other';
  const person = org + '-recorder';
  const email = person + '@example.test';
  const password = randomUUID();
  const draftReference = 'Backdated supplier draft';
  const hiddenReference = 'Other branch private payment';
  const newer = 'Newer movement ';
  const db = new Client({ connectionString: ownerUrl });
  await db.connect();
  try {
    expect(
      (await db.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'))
        .rows
    ).toEqual([{ rolsuper: false, rolbypassrls: false }]);
    await db.query('BEGIN');
    await db.query("SELECT set_config('app.is_platform_admin','true',true)");
    await db.query(
      `INSERT INTO organizations (id,slug,"legalName","displayName",vertical,status,"deploymentMode","createdAt","updatedAt")
       VALUES ($1,$1,'Synthetic Draft Pharmacy','Synthetic Draft Pharmacy','PHARMACY','ACTIVE','SHARED',now(),now())`,
      [org]
    );
    await db.query(
      `INSERT INTO organization_departments (id,"organizationId",key,name,"updatedAt") VALUES ($1,$2,'Finance','Finance',now())`,
      [org + '-department', org]
    );
    await db.query(
      `INSERT INTO organization_roles (id,"organizationId",key,name,"isSystem","updatedAt") VALUES ($1,$2,'finance','Finance',true,now())`,
      [org + '-role', org]
    );
    for (const capability of PHARMACY_ROLE_TEMPLATES.find((role) => role.key === 'finance')!
      .capabilities) {
      await db.query(
        `INSERT INTO organization_role_permissions (id,"organizationId","organizationRoleId",capability,effect) VALUES ($1,$2,$3,$4,'ALLOW')`,
        [randomUUID(), org, org + '-role', capability]
      );
    }
    await db.query(
      `INSERT INTO users (id,"organizationId","organizationRoleId",name,email,password,department,title,role,status,"updatedAt")
       VALUES ($1,$2,$3,'Synthetic Accountant',$4,$5,'Finance','Accountant','EMPLOYEE','ACTIVE',now())`,
      [person, org, org + '-role', email, await hash(password, 10)]
    );
    for (const id of [branch, otherBranch]) {
      await db.query(
        `INSERT INTO pharmacy_branches (id,"organizationId",code,name,"addressLine",city,"provinceCode","updatedAt")
         VALUES ($1,$2,$1,$1,'Test Road','Lahore','PB',now())`,
        [id, org]
      );
    }
    await db.query(
      `INSERT INTO pharmacy_branch_assignments (id,"organizationId","branchId","userId","updatedAt") VALUES ($1,$2,$3,$4,now())`,
      [randomUUID(), org, branch, person]
    );
    for (const key of ['pharmacy-core', 'pharmacy-finance', 'pharmacy-reports']) {
      await db.query(
        `INSERT INTO platform_modules (id,key,name,category,band,vertical,"updatedAt") VALUES ($1,$1,$1,'Pharmacy','VERTICAL_OPTIONAL','PHARMACY',now()) ON CONFLICT (key) DO NOTHING`,
        [key]
      );
      await db.query(
        `INSERT INTO organization_modules (id,"organizationId","moduleId",status,"startsAt","updatedAt") SELECT $1,$2,id,'ENABLED',now(),now() FROM platform_modules WHERE key=$3`,
        [randomUUID(), org, key]
      );
    }
    await db.query(
      "SELECT set_config('app.is_platform_admin','false',true), set_config('app.current_organization_id',$1,true)",
      [org]
    );
    await db.query(
      `INSERT INTO pharmacy_bookkeeping_transactions
       (id,"organizationId","branchId",reference,kind,status,"amountMinor","occurredAt","idempotencyKey","createdByUserId")
       SELECT $1 || '-' || i,$1,$2,$4 || i,'CUSTOMER_RECEIPT','CANCELLED',100,
              '2026-11-01T12:00:00Z'::timestamp + i * interval '1 minute',$1 || '-' || i,$3
         FROM generate_series(1,51) i`,
      [org, branch, person, newer]
    );
    await db.query(
      `INSERT INTO pharmacy_bookkeeping_transactions
       (id,"organizationId","branchId",reference,kind,status,"amountMinor","occurredAt","idempotencyKey","createdByUserId","supplierDraftFunding")
       VALUES ($1,$2,$3,$4,'SUPPLIER_PAYMENT','PENDING',100,'2026-10-01T12:00:00Z',$1,$5,'BANK')`,
      [org + '-hidden', org, otherBranch, hiddenReference, person]
    );
    await db.query('COMMIT');

    app.hostname = org + '.localhost';
    await page.goto(new URL('/login?callbackUrl=%2Fpharmacy%2Ffinance', app).href);
    await page.getByLabel(/email/i).fill(email);
    await page.locator('input[name="password"]').fill(password);
    await page.getByRole('button', { name: /sign in/i }).click();
    await page.waitForURL((url) => url.pathname === '/pharmacy/finance');
    const recent = page.getByRole('region', { name: 'Recent transactions' });
    await recent.waitFor();
    await expect(recent.getByRole('row').filter({ hasText: newer })).toHaveCount(50);
    const record = page
      .locator('form')
      .filter({ has: page.getByRole('button', { name: 'Post transaction' }) });
    await record.getByRole('combobox', { name: 'Workflow' }).click();
    await page.getByRole('option', { name: 'Supplier payment', exact: true }).click();
    await record.getByLabel('Reference', { exact: true }).fill(draftReference);
    await record.getByLabel('Amount in selected currency').fill('10.00');
    await record.getByLabel('Posting date').fill('2026-10-01');
    await record.getByLabel('Counterparty name').fill('Synthetic supplier');
    await record.getByRole('button', { name: 'Post transaction' }).click();
    await page.waitForURL(
      (url) => url.searchParams.get('notice') === 'Payment draft saved for approval.'
    );
    await page.getByText('Payment draft saved for approval.').waitFor();
    await expect(recent.getByRole('row').filter({ hasText: draftReference })).toHaveCount(0);
    const result = page.getByRole('region', { name: 'Pending payment draft result' });
    const draftRow = result.getByRole('row').filter({ hasText: draftReference });
    await expect(draftRow).toHaveCount(1);
    await expect(draftRow.getByRole('button', { name: 'Post payment' })).toBeEnabled();

    const find = async (ref: string) => {
      await page.getByLabel('Exact payment reference').fill(ref);
      await page.getByRole('button', { name: 'Find draft', exact: true }).click();
      await page.waitForURL((url) => url.searchParams.get('draftReference') === ref);
    };
    await find(hiddenReference);
    await expect(
      page.getByText('No pending payment draft with that reference in this branch.')
    ).toBeVisible();
    await expect(result).toHaveCount(0);
    await find(draftReference);
    await expect(draftRow).toHaveCount(1);
    await draftRow.getByRole('button', { name: 'Post payment' }).click();
    await page.waitForURL(
      (url) => url.searchParams.get('notice') === 'Someone else must post a payment you recorded.'
    );
    await page.getByText('Someone else must post a payment you recorded.').waitFor();
    await expect(draftRow).toHaveCount(1);
    await draftRow.getByRole('button', { name: 'Cancel draft' }).click();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await draftRow.getByRole('button', { name: 'Cancel draft' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Confirm cancellation' }).click();
    await page.waitForURL((url) => url.searchParams.get('notice') === 'Payment draft cancelled.');
    await page.getByText('Payment draft cancelled.').waitFor();
    await find(draftReference);
    await expect(
      page.getByText('No pending payment draft with that reference in this branch.')
    ).toBeVisible();
    await expect(recent.getByRole('row').filter({ hasText: newer })).toHaveCount(50);

    await db.query("SELECT set_config('app.current_organization_id', $1, false)", [org]);
    expect(
      (
        await db.query(
          `SELECT status,"journalEntryId" FROM pharmacy_bookkeeping_transactions WHERE "organizationId"=$1 AND reference=$2`,
          [org, draftReference]
        )
      ).rows
    ).toEqual([{ status: 'CANCELLED', journalEntryId: null }]);
  } finally {
    await db.end();
  }
});
