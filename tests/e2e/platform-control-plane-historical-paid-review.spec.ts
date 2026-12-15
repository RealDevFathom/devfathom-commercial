import { randomUUID } from 'node:crypto';
import { hash } from 'bcryptjs';
import { expect, test } from '@playwright/test';

import {
  loginPlatformRequest,
  platformMutationHeaders,
  withAdminDatabase,
} from './fixtures/platform-control-plane';

const key = `paid-review-${randomUUID()}`;
const path = '/platform/commercial/paid-review';
const number = (label: string) => `${key}-${label}`;
const manualReason = 'Synthetic private review reason';
const identities = Object.fromEntries(
  ['FINANCE', 'SALES', 'AUDITOR', 'SUPPORT'].map((role) => [
    role,
    { email: `${role.toLowerCase()}-${key}@e2e.invalid`, password: 'Synthetic-billing-review-42!' },
  ])
) as Record<'FINANCE' | 'SALES' | 'AUDITOR' | 'SUPPORT', { email: string; password: string }>;

function verifyDisposableDatabase() {
  const runtime = new URL(process.env.DATABASE_URL ?? '');
  const fixture = new URL(process.env.PLAYWRIGHT_DATABASE_ADMIN_URL ?? '');
  if (
    [runtime, fixture].some(
      ({ protocol, hostname, pathname }) =>
        !['postgres:', 'postgresql:'].includes(protocol) ||
        !['127.0.0.1', 'localhost', '[::1]'].includes(hostname) ||
        !/(?:^|[_-])(test|e2e|disposable)(?:[_-]|$)/i.test(pathname.slice(1))
    ) ||
    runtime.host !== fixture.host ||
    runtime.pathname !== fixture.pathname
  ) {
    throw new Error('Paid invoice review requires a disposable loopback test database.');
  }
}

test.beforeAll(async () => {
  verifyDisposableDatabase();
  await withAdminDatabase(async (db) => {
    const { rows } = await db.query(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
    );
    expect(rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
    await db.query('BEGIN');
    try {
      await db.query("SELECT set_config('app.is_platform_admin','true',true)");
      await db.query(
        `INSERT INTO organizations (id, slug, "legalName", "displayName", "updatedAt")
         VALUES ($1, $1, 'Synthetic Paid invoice review', 'Synthetic Paid invoice review', now())`,
        [key]
      );
      const passwordHash = await hash(identities.FINANCE.password, 12);
      for (const [role, { email }] of Object.entries(identities)) {
        await db.query(
          `INSERT INTO platform_users (id,name,email,"passwordHash",role,active,"mfaRequired","updatedAt")
           VALUES ($1,$1,$2,$3,$4::"PlatformRole",true,false,now())`,
          [number(role.toLowerCase()), email, passwordHash, role]
        );
      }
      const paidAt = '2026-02-03T04:05:06.007Z';
      for (const label of ['mismatch', 'settled', 'manual', 'manual-no-mismatch']) {
        const invoice = number(label);
        const manual = label === 'manual' || label === 'manual-no-mismatch';
        await db.query(
          `INSERT INTO platform_invoices (id,"organizationId",number,status,currency,subtotal,total,
             "lineItems","dueAt","paidAt","updatedAt")
           VALUES ($1,$2,$1,$3::"PlatformInvoiceStatus",'USD',1000.50,1000.50,'[]','2096-02-04',$4,now())`,
          [invoice, key, manual ? 'ISSUED' : 'PAID', manual ? null : paidAt]
        );
        if (label !== 'manual-no-mismatch') {
          await db.query(
            `INSERT INTO platform_payments (id,"organizationId","invoiceId",status,amount,currency,"updatedAt")
             VALUES ($1,$2,$3,'SUCCEEDED',1000.50,'PKR',now())`,
            [`${invoice}-pkr`, key, invoice]
          );
        }
        if (label === 'settled') {
          await db.query(
            `INSERT INTO platform_payments (id,"organizationId","invoiceId",status,amount,currency,"updatedAt")
             VALUES ($1,$2,$3,'SUCCEEDED',1000.50,'USD',now())`,
            [`${invoice}-usd`, key, invoice]
          );
        }
      }
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    }
  });
});

async function snapshot() {
  return withAdminDatabase(async (db) => {
    await db.query('BEGIN READ ONLY');
    try {
      await db.query("SELECT set_config('app.is_platform_admin','true',true)");
      const {
        rows: [state],
      } = await db.query(
        `SELECT
           (SELECT jsonb_agg(to_jsonb(i) ORDER BY i.id) FROM platform_invoices i WHERE i."organizationId"=$1) AS invoices,
           (SELECT jsonb_agg(to_jsonb(p) ORDER BY p.id) FROM platform_payments p WHERE p."organizationId"=$1) AS payments,
           (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM platform_audit_logs a WHERE a."organizationId"=$1) AS audit`,
        [key]
      );
      return state;
    } finally {
      await db.query('ROLLBACK');
    }
  });
}

test('current billing and Audit readers see a read-only review with no ledger changes', async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(120_000);
  await loginPlatformRequest(page.request, identities.FINANCE);
  for (const label of ['manual', 'manual-no-mismatch']) {
    const status = await page.request.post('/api/platform/control', {
      headers: platformMutationHeaders,
      data: {
        action: 'commercial.invoice.status',
        payload: { id: number(label), status: 'PAID', reason: manualReason },
      },
    });
    await expect(status).toBeOK();
  }
  const original = await snapshot();
  expect(original.audit).toEqual(
    expect.arrayContaining(
      ['manual', 'manual-no-mismatch'].map((label) =>
        expect.objectContaining({
          action: 'commercial.invoice.status',
          targetId: number(label),
          actorPlatformUserId: number('finance'),
          reason: manualReason,
          success: true,
        })
      )
    )
  );
  const errors: string[] = [];
  const mutations: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/platform/control' && request.method() !== 'GET') {
      mutations.push(request.method());
    }
  });

  await page.goto('/platform/commercial');
  await page.getByRole('link', { name: 'Review historical Paid invoices' }).click();
  await expect(page).toHaveURL(new RegExp(`${path}$`));
  const heading = page.getByRole('heading', { name: 'Historical Paid invoice review' });
  const region = page.getByRole('region', { name: 'Recorded settlement mismatches' });
  await expect(heading).toBeVisible();
  await expect(
    region.getByRole('row', { name: new RegExp(`${number('mismatch')} `) })
  ).toContainText(/USD\s+0\.00/);
  await expect(region.getByRole('row', { name: new RegExp(`${number('manual')} `) })).toBeVisible();
  await expect(region.getByRole('row', { name: new RegExp(number('settled')) })).toHaveCount(0);
  await expect(
    region.getByRole('row', { name: new RegExp(number('manual-no-mismatch')) })
  ).toHaveCount(0);
  await expect(region.getByRole('columnheader', { name: 'Audit evidence' })).toHaveCount(0);
  await expect(page.getByText(manualReason, { exact: false })).toHaveCount(0);
  await expect(region.getByText(number('finance'), { exact: false })).toHaveCount(0);
  await expect(page.locator('main form')).toHaveCount(0);

  for (const width of [375, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const theme of ['light', 'dark']) {
      const control = page.getByRole('button', { name: `Use ${theme} theme` });
      if (await control.count()) await control.click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      for (const reducedMotion of ['reduce', 'no-preference'] as const) {
        await page.emulateMedia({ reducedMotion });
        await expect(heading).toBeVisible();
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
        ).toBe(true);
        expect(await page.locator('main').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
          true
        );
      }
      await page.screenshot({
        path: testInfo.outputPath(`paid-review-${width}-${theme}.png`),
        fullPage: true,
      });
    }
  }
  await page.setViewportSize({ width: 375, height: 900 });
  await page.getByRole('button', { name: 'Open platform navigation' }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Open platform navigation' })).toBeFocused();
  await page.getByRole('link', { name: 'Back to Commercial' }).focus();
  await page.keyboard.press('Tab');
  await expect(region).toBeFocused();
  await page.goto(`${path}?before=invalid*cursor`);
  await expect(page.getByRole('main').getByRole('alert')).toHaveText(
    'This link does not identify a valid batch of Paid invoices.'
  );
  await page.goto('/platform/audit');
  await expect(page).toHaveURL(/\/platform\/organizations(?:\/|$)/);

  const sales = await browser.newContext({ baseURL });
  try {
    await loginPlatformRequest(sales.request, identities.SALES);
    const salesPage = await sales.newPage();
    await salesPage.goto(path);
    const salesReview = salesPage.getByRole('region', { name: 'Recorded settlement mismatches' });
    await expect(
      salesReview.getByRole('row', { name: new RegExp(`${number('manual')} `) })
    ).toBeVisible();
    await expect(salesReview.getByRole('columnheader', { name: 'Audit evidence' })).toHaveCount(0);
    await expect(salesPage.getByText(manualReason, { exact: false })).toHaveCount(0);
    await expect(salesReview.getByText(number('finance'), { exact: false })).toHaveCount(0);
    await salesPage.goto('/platform/audit');
    await expect(salesPage).toHaveURL(/\/platform\/organizations(?:\/|$)/);
  } finally {
    await sales.close();
  }

  const auditor = await browser.newContext({ baseURL });
  try {
    await loginPlatformRequest(auditor.request, identities.AUDITOR);
    const auditPage = await auditor.newPage();
    await auditPage.goto(path);
    await expect(
      auditPage.getByRole('row', { name: new RegExp(`${number('manual')} `) })
    ).toContainText('Manual Paid recorded');
    await expect(
      auditPage.getByRole('row', { name: new RegExp(number('mismatch')) })
    ).toContainText('Manual Paid not established');
    await expect(auditPage.getByText(/not who approved it/)).toBeVisible();
    await expect(auditPage.getByText(manualReason, { exact: false })).toHaveCount(0);
    await expect(
      auditPage
        .getByRole('region', { name: 'Recorded settlement mismatches' })
        .getByText(number('finance'), { exact: false })
    ).toHaveCount(0);
  } finally {
    await auditor.close();
  }

  expect(await snapshot()).toEqual(original);
  expect(mutations).toEqual([]);
  expect(errors).toEqual([]);
});

test('a platform login is required, and non-Commercial platform sessions see no review', async ({
  page,
}) => {
  await page.goto(path);
  await expect(page).toHaveURL(/\/platform\/login/);
  await loginPlatformRequest(page.request, identities.SUPPORT);
  await page.goto(path);
  await expect(page).toHaveURL(/\/platform\/organizations(?:\/|$)/);
  await expect(page.getByRole('heading', { name: 'Historical Paid invoice review' })).toHaveCount(
    0
  );
  await expect(page.getByText(number('mismatch'), { exact: false })).toHaveCount(0);
});
