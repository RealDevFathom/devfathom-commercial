import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import pg from 'pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

test.skip(process.env.PHARMACY_E2E !== '1', 'Requires a fresh, disposable pharmacy seed.');

const widths = [375, 768, 1024, 1440] as const;
const themes = ['light', 'dark'] as const;
const evidence = resolve('qa/pack4/s10');
const ownerEmail = 'owner.loyalty-s10@pharmacy-counter-e2e.devfathom.invalid';
const ownerId = 'user_pharmacy_loyalty_s10';
const customerId = 'customer_pharmacy_loyalty_s10';
const customerName = 'Synthetic Loyalty Customer';
const entryId = 'prepaid_entry_pharmacy_loyalty_s10';

const screens = [
  {
    slug: 'loyalty',
    route: '/pharmacy/loyalty',
    heading: 'Loyalty points',
    action: 'Save earning rate',
    denialHeading: 'Loyalty access required',
    denialText: 'An authorized owner and Pharmacy CRM package are required.',
  },
  {
    slug: 'prepaid',
    route: '/pharmacy/loyalty/prepaid',
    heading: 'Prepaid tiers',
    action: 'Save dated settings',
    denialHeading: 'Prepaid console unavailable',
    denialText: 'An authorized owner and Pharmacy CRM access are required. Check access and retry.',
  },
] as const;

type Screen = (typeof screens)[number];
type Theme = (typeof themes)[number];
type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>;

function isLoopback(url: URL) {
  return ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
}

async function seedLoyalty() {
  if (process.env.STAGING_DEMO_SEED === '1') throw new Error('S10 does not run against staging.');
  const databaseUrl = resolvePharmacyE2eDatabaseUrl();
  if (!isLoopback(new URL(databaseUrl))) throw new Error('S10 requires a loopback database.');
  const db = new pg.Client({ connectionString: databaseUrl });
  await db.connect();
  const org = PHARMACY_E2E.organizationId;
  const tier = 'prepaid_tier_pharmacy_loyalty_s10';
  const account = 'prepaid_account_pharmacy_loyalty_s10';
  try {
    const role = await db.query(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
    );
    expect(role.rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
    await db.query('BEGIN');
    await db.query("SELECT set_config('app.current_organization_id', $1, true)", [org]);
    // License CRM in the synthetic package the counter seed created. The platform
    // catalog setup uses the same transaction context as the existing seed.
    await db.query("SELECT set_config('app.is_platform_admin', 'true', true)");
    await db.query(
      `INSERT INTO platform_modules (id, key, name, category, band, vertical, "routePrefix", "updatedAt")
       VALUES ('module_pharmacy_loyalty_s10', 'pharmacy-crm', 'Pharmacy CRM', 'Customers',
               'VERTICAL_OPTIONAL', 'PHARMACY', '/pharmacy/loyalty', NOW())
       ON CONFLICT (key) DO NOTHING`
    );
    const license = await db.query(
      `INSERT INTO platform_package_modules (id, "packageId", "moduleId", enabled)
       SELECT 'license_pharmacy_loyalty_s10', $1, id, true
       FROM platform_modules WHERE key = 'pharmacy-crm'
       ON CONFLICT ("packageId", "moduleId") DO UPDATE SET enabled = true`,
      [PHARMACY_E2E.packageId]
    );
    expect(license.rowCount).toBe(1);
    await db.query("SELECT set_config('app.is_platform_admin', 'false', true)");
    // The seeded counter administrator is not an owner. Create a separate
    // synthetic system Owner with the disposable seed's login password.
    await db.query(
      `INSERT INTO organization_roles (id, "organizationId", key, name, "isSystem", "updatedAt")
       VALUES ('role_pharmacy_loyalty_s10', $1, 'owner', 'Owner', true, NOW())
       ON CONFLICT ("organizationId", key) DO NOTHING`,
      [org]
    );
    const owner = await db.query(
      `INSERT INTO users (id, "organizationId", "organizationRoleId", name, email, password,
                          role, department, title, "updatedAt")
       SELECT $1, u."organizationId", r.id, 'Synthetic Loyalty Owner', $2, u.password,
              'ADMIN', u.department, 'Owner', NOW()
       FROM users u
       JOIN organization_roles r ON r."organizationId" = u."organizationId" AND r.key = 'owner'
       WHERE u.id = $3 AND u."organizationId" = $4
       ON CONFLICT (id) DO UPDATE SET password = EXCLUDED.password`,
      [ownerId, ownerEmail, PHARMACY_E2E.adminId, org]
    );
    expect(owner.rowCount).toBe(1);
    await db.query(
      `INSERT INTO pharmacy_patients (id, "organizationId", "displayName", "updatedAt")
       VALUES ('patient_pharmacy_loyalty_s10', $1, $2, NOW()) ON CONFLICT (id) DO NOTHING`,
      [org, customerName]
    );
    await db.query(
      `INSERT INTO pharmacy_customers (id, "organizationId", "patientId", "displayName", "updatedAt")
       VALUES ($1, $2, 'patient_pharmacy_loyalty_s10', $3, NOW()) ON CONFLICT (id) DO NOTHING`,
      [customerId, org, customerName]
    );
    await db.query(
      `INSERT INTO pharmacy_prepaid_tier_versions
         (id, "organizationId", version, tiers, refundable, "effectiveFrom", "actorId")
       VALUES ($1, $2, 1, '[]', false, TIMESTAMP '2026-09-01 10:15:00', $3)
       ON CONFLICT (id) DO NOTHING`,
      [tier, org, ownerId]
    );
    await db.query(
      `INSERT INTO pharmacy_prepaid_accounts
         (id, "organizationId", "customerId", "balanceMinor", "qualifyingMinor")
       VALUES ($1, $2, $3, 10000, 10000) ON CONFLICT (id) DO NOTHING`,
      [account, org, customerId]
    );
    await db.query(
      `INSERT INTO pharmacy_prepaid_entries
         (id, "organizationId", "branchId", "accountId", sequence, kind, "amountMinor",
          "refundableDeltaMinor", "balanceAfterMinor", "refundableAfterMinor",
          "qualifyingAfterMinor", "discountBasisPointsAfter", refundable,
          "actorId", "idempotencyKey", "createdAt")
       VALUES ($1, $2, $3, $4, 1, 'PAYMENT', 10000, 0, 10000, 0, 10000, 0, false,
               $5, 'fixture_pharmacy_loyalty_s10', TIMESTAMP '2026-09-01 10:30:00')
       ON CONFLICT (id) DO NOTHING`,
      [entryId, org, PHARMACY_E2E.branchId, account, ownerId]
    );
    await db.query('COMMIT');
  } finally {
    // The fixture includes immutable entries. Dispose the entire test database after the run.
    await db.end();
  }
}

async function signIn(page: Page, email: string) {
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!password) throw new Error('PHARMACY_E2E_ADMIN_PASSWORD must match the disposable seed.');
  await page.goto('/login?callbackUrl=%2Fpharmacy%2Floyalty');
  const passwordField = page.getByLabel('Password', { exact: true });
  // An inert click before hydration would submit the wrong way or lose the draft.
  await expect(async () => {
    if ((await passwordField.getAttribute('type')) === 'password')
      await page.getByRole('button', { name: 'Show password', exact: true }).click();
    await expect(passwordField).toHaveAttribute('type', 'text', { timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  await page.getByLabel('Email', { exact: true }).fill(email);
  await passwordField.fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const chooser = page.getByRole('button', { name: /Fathom Pharmacy E2E/i });
  await Promise.race([
    chooser.waitFor({ state: 'visible' }),
    page.waitForURL('**/pharmacy/loyalty', { waitUntil: 'commit' }),
  ]);
  if (await chooser.isVisible()) await chooser.click();
  await expect(page).toHaveURL(/\/pharmacy\/loyalty$/);
}

function watchFailures(page: Page) {
  const failures: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') failures.push(`console: ${message.text()}`);
  });
  page.on('pageerror', (error) => failures.push(`uncaught: ${error.message}`));
  page.on('requestfailed', (request) =>
    failures.push(`${request.method()} ${request.url()}: ${request.failure()?.errorText}`)
  );
  page.on('response', (response) => {
    if (response.status() >= 400) failures.push(`HTTP ${response.status()} ${response.url()}`);
  });
  return failures;
}

function mainAction(page: Page, screen: Screen) {
  return page.getByRole('main').getByRole('button', { name: screen.action, exact: true });
}

async function openOwnerScreen(page: Page, screen: Screen, theme: Theme) {
  await page.addInitScript((theme) => localStorage.setItem('theme', theme), theme);
  // Select only the disposable customer's own record so the prepaid ledger is populated.
  const route =
    screen.slug === 'prepaid' ? `${screen.route}?customerId=${customerId}` : screen.route;
  const response = await page.goto(route, { waitUntil: 'load' });
  expect(response?.status()).toBe(200);
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  await expect(mainAction(page, screen)).toBeEnabled();
  if (screen.slug === 'prepaid')
    await expect(page.getByRole('heading', { name: 'Prepaid ledger' })).toBeVisible();
  await expect(page.getByRole('link', { name: customerName, exact: true })).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

async function capture(page: Page, screen: Screen, width: number, theme: Theme) {
  await mkdir(evidence, { recursive: true });
  await page.screenshot({
    path: resolve(evidence, `${screen.slug}-${width}-${theme}.png`),
    fullPage: true,
    animations: 'disabled',
    caret: 'initial',
    scale: 'css',
    // The shell scrolls its canvas internally. Expand only its block size for
    // the capture, leaving the tested viewport width and theme intact.
    style: `
      .studio-viewport, .studio-shell, .studio-canvas {
        height: auto !important;
        max-height: none !important;
      }
      .studio-viewport { min-height: 100dvh; }
      .studio-canvas { flex: none !important; overflow: visible !important; }
      nextjs-portal { display: none !important; }
    `,
  });
}

async function checkControlNames(page: Page) {
  const roles = [
    'button',
    'link',
    'textbox',
    'searchbox',
    'combobox',
    'listbox',
    'spinbutton',
    'checkbox',
    'radio',
    'switch',
    'slider',
  ] as const;
  await Promise.all(
    roles.map(async (role) => {
      const [all, named] = await Promise.all([
        page.getByRole(role).count(),
        page.getByRole(role, { name: /\S/ }).count(),
      ]);
      expect.soft(named, `all visible ${role} controls have an accessible name`).toBe(all);
    })
  );
  // Password and some native fields have no implicit ARIA role.
  const fields = await page
    .locator('input:not([type="hidden"]):visible, textarea:visible, select:visible')
    .all();
  await Promise.all(
    fields.map(async (field) => {
      if ((await field.getAttribute('aria-hidden')) !== 'true')
        await expect.soft(field, 'native form field').toHaveAccessibleName(/\S/, { timeout: 800 });
    })
  );
}

function focusPaint(action: Locator) {
  return action.evaluate((element) => {
    const { outlineStyle, outlineWidth, outlineColor, boxShadow, borderColor } =
      getComputedStyle(element);
    return { outlineStyle, outlineWidth, outlineColor, boxShadow, borderColor };
  });
}

async function checkTabFocus(page: Page, action: Locator) {
  const before = await focusPaint(action);
  for (let i = 0; i < 80 && !(await action.evaluate((el) => el === document.activeElement)); i++)
    await page.keyboard.press('Tab');
  await expect(action).toBeFocused();
  await expect(action).toBeInViewport();
  await expect
    .poll(async () => {
      const after = await focusPaint(action);
      const keyboardFocus = await action.evaluate((el) => el.matches(':focus-visible'));
      const outline =
        after.outlineStyle !== 'none' &&
        parseFloat(after.outlineWidth) > 0 &&
        (after.outlineWidth !== before.outlineWidth || after.outlineColor !== before.outlineColor);
      const ring = after.boxShadow !== 'none' && after.boxShadow !== before.boxShadow;
      return keyboardFocus && (outline || ring || after.borderColor !== before.borderColor);
    })
    .toBe(true);
  await page.keyboard.press('Tab');
  await expect(action).not.toBeFocused();
}

const permissionKey = /\b[a-z][a-z0-9-]*:(?:[a-zA-Z][a-zA-Z0-9-]*\b|\*)/;
const placeholder = /\b(?:undefined|null|NaN)\b/i;
const uppercaseEnum =
  /\b(?:[A-Z]{2,}(?:_[A-Z0-9]+)+|PAYMENT|SPEND|RESTORE|REFUND|EARN|REDEEM|ADJUSTMENT|EXPIRY)\b/g;
const utcTime =
  /\b(?:UTC|GMT)\b|\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]00:00)\b/g;
const generatedId =
  /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|\bc[a-z0-9]{24}\b|\b[0-9A-HJKMNP-TV-Z]{26}\b/;

test.describe('Pharmacy loyalty screen QA', () => {
  let owner: StorageState;

  test.describe.configure({ mode: 'default', timeout: 120_000 });

  test.beforeAll(async ({ browser, baseURL }) => {
    test.setTimeout(120_000);
    if (!baseURL || !isLoopback(new URL(baseURL))) throw new Error('S10 requires a loopback app.');
    await seedLoyalty();
    const context = await browser.newContext({ baseURL });
    try {
      await signIn(await context.newPage(), ownerEmail);
      owner = await context.storageState();
    } finally {
      await context.close();
    }
  });

  for (const screen of screens) {
    for (const width of widths) {
      for (const theme of themes) {
        test(`${screen.heading}, ${width}px, ${theme}`, async ({ browser, baseURL, isMobile }) => {
          // The explicit viewport sweep is the same Chromium QA matrix in both default projects.
          // Keep a single writer per evidence path.
          test.skip(isMobile, 'Run the explicit width sweep in the desktop Chromium project.');
          const context = await browser.newContext({
            baseURL,
            storageState: owner,
            viewport: { width, height: 900 },
            colorScheme: theme,
            reducedMotion: theme === 'dark' ? 'reduce' : 'no-preference',
          });
          try {
            const page = await context.newPage();
            const failures = watchFailures(page);
            await openOwnerScreen(page, screen, theme);
            await capture(page, screen, width, theme);

            await expect.soft(page.locator('h1')).toHaveCount(1);
            await expect.soft(page.locator('h1')).toHaveText(screen.heading);
            const overflow = await page.evaluate(() => {
              const elements = [
                document.documentElement,
                document.body,
                document.querySelector('main')!,
              ];
              return elements.map((el) => Math.max(0, el.scrollWidth - el.clientWidth));
            });
            expect
              .soft(overflow, 'horizontal overflow of document, body, and app canvas')
              .toEqual([0, 0, 0]);

            await checkControlNames(page);
            await checkTabFocus(page, mainAction(page, screen));
            expect(failures).toEqual([]);
          } finally {
            await context.close();
          }
        });
      }
    }
    test(`${screen.heading} does not expose internal words or values`, async ({
      browser,
      baseURL,
      isMobile,
    }) => {
      test.skip(isMobile, 'Run the explicit width sweep in the desktop Chromium project.');
      const views: { label: string; visible: string }[] = [];
      for (const width of widths) {
        for (const theme of themes) {
          const label = `${width}px, ${theme}`;
          await test.step(label, async () => {
            const context = await browser.newContext({
              baseURL,
              storageState: owner,
              viewport: { width, height: 900 },
              colorScheme: theme,
            });
            try {
              const page = await context.newPage();
              await openOwnerScreen(page, screen, theme);
              const visible = await page.locator('body').innerText();
              views.push({ label, visible });
              expect(visible, label).not.toMatch(permissionKey);
              expect(visible, label).not.toMatch(placeholder);
              expect(visible, label).not.toMatch(generatedId);
              expect(visible, label).not.toContain(PHARMACY_E2E.branchId);
              expect(visible, label).not.toContain(PHARMACY_E2E.organizationId);
              if (screen.slug === 'loyalty') {
                expect(visible, label).not.toMatch(uppercaseEnum);
                expect(visible, label).not.toMatch(utcTime);
                expect(visible, label).not.toContain(entryId);
              } else {
                expect(visible, label).not.toContain(customerId);
                // The exact known matches are asserted separately below. New leaks still fail.
                expect(
                  visible.match(uppercaseEnum)?.filter((value) => value !== 'PAYMENT') ?? [],
                  label
                ).toEqual([]);
                expect(
                  visible.match(utcTime)?.filter((value) => value !== 'UTC') ?? [],
                  label
                ).toEqual([]);
              }
            } finally {
              await context.close();
            }
          });
        }
      }
      if (screen.slug === 'loyalty') {
        // The "Loyalty no." column displays the customer's internal ID.
        test.fail();
        for (const { label, visible } of views)
          expect.soft(visible, label).not.toContain(customerId);
      } else {
        // Prepaid exposes UTC timestamps, the raw PAYMENT enum, and the internal ledger entry ID.
        test.fail();
        for (const { label, visible } of views) {
          expect.soft(visible, label).not.toMatch(utcTime);
          expect.soft(visible, label).not.toMatch(uppercaseEnum);
          expect.soft(visible, label).not.toContain(entryId);
        }
      }
    });
  }

  test('seeded cashier gets each loyalty screen or its access refusal, never an error', async ({
    page,
    isMobile,
  }) => {
    test.skip(isMobile, 'The cashier smoke check runs once in desktop Chromium.');
    await signIn(page, PHARMACY_E2E.cashierEmail);
    for (const screen of screens) {
      await test.step(screen.heading, async () => {
        const failures = watchFailures(page);
        const response = await page.goto(screen.route, { waitUntil: 'load' });
        expect(response?.status()).toBe(200);
        await expect(
          page.getByRole('heading', { level: 1, name: screen.heading, exact: true })
        ).toBeVisible();
        const main = page.getByRole('main');
        const denial = main.getByRole('heading', { name: screen.denialHeading, exact: true });
        const action = mainAction(page, screen);
        await expect(action.or(denial)).toBeVisible();
        if (await denial.isVisible()) {
          await expect(main.getByRole('alert')).toHaveText(screen.denialText);
          await expect(action).toHaveCount(0);
          await expect(main.getByText(customerName, { exact: true })).toHaveCount(0);
        } else {
          await expect(action).toBeEnabled();
          await expect(main.getByRole('alert')).toHaveCount(0);
        }
        await expect(
          main.getByRole('heading', { name: /ledger unavailable|something went wrong/i })
        ).toHaveCount(0);
        expect(failures).toEqual([]);
      });
    }
  });
});
